// POST /api/chat
// The app sends the last 15 chat messages + the user's data (goal, what they ate today, meal times...).
// Gemini answers like a nutritionist, can show meal cards, and can ask the app to log a meal.
//
// Request: {
//   messages: [{ role: "user" | "bot", text, meals? }],   (the last one is the user's new message)
//   user: { name, goal, calorieGoal, macroGoals, eatenToday, todayMeals, currentKg, goalKg, mealTimes, now, ... },
//   images?: [{ data: "<base64>", mimeType: "image/jpeg" }]  (up to 3 photos sent in the chat; the old image/mimeType still works)
// }
// Answers:
//   200 -> { reply, meals: [...], action, model }
//          action: { type: "none" } | { type: "add_meal", mealIndex, mealType, time }
//                | { type: "add_to_meal", mealIndex, mealId, added: { name, calories, protein, carbs, fats } }
//                  ("and also an apple" -> add only `added` to the meal that's already logged)
//   400 -> missing or wrong data
//   429 -> no AI requests left (with resetAt) or too many in one minute
//   502 -> the AI's answer was broken, or the AI isn't available

import { Router } from 'express';

import { AIError, askGemini } from '../lib/gemini.js';
import { chatInstructions, chatSchema } from '../lib/prompts.js';
import { validateChat } from '../lib/validate.js';

const router = Router();

const MAX_MESSAGES = 15;
const MAX_TEXT = 1000; // characters in one message
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
const MAX_PHOTO_CHARS = 4_400_000;

const number = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Math.round(Number(value)) : fallback);
const text = (value, max = 100) => String(value ?? '').trim().slice(0, max);

// The user's data, cleaned (so nothing strange goes into the AI's instructions)
function cleanUser(user = {}) {
  const eaten = user.eatenToday ?? {};
  const macros = user.macroGoals ?? {};
  const times = user.mealTimes ?? {};
  return {
    name: text(user.name, 40) || 'there',
    goal: ['lose', 'maintain', 'gain'].includes(user.goal) ? user.goal : 'maintain',
    calorieGoal: number(user.calorieGoal, 2000),
    macroGoals: { protein: number(macros.protein), carbs: number(macros.carbs), fats: number(macros.fats) },
    eatenToday: { calories: number(eaten.calories), protein: number(eaten.protein), carbs: number(eaten.carbs), fats: number(eaten.fats) },
    todayMeals: (Array.isArray(user.todayMeals) ? user.todayMeals : []).slice(0, 20).map((meal) => ({
      id: text(meal.id, 40),
      name: text(meal.name, 60),
      type: text(meal.type, 10),
      calories: number(meal.calories),
      protein: number(meal.protein),
      carbs: number(meal.carbs),
      fats: number(meal.fats),
      time: text(meal.time, 8),
      source: text(meal.source, 12), // where it was logged from: Scan, Search, Build, Chat...
    })),
    currentKg: number(user.currentKg),
    goalKg: number(user.goalKg),
    mealTimes: { breakfast: text(times.breakfast, 5) || '09:00', lunch: text(times.lunch, 5) || '14:00', dinner: text(times.dinner, 5) || '20:00' },
    now: text(user.now, 40) || new Date().toISOString(),
    conditions: Array.isArray(user.conditions) ? user.conditions.slice(0, 5).map((item) => text(item, 40)) : [],
    allergies: text(user.allergies, 120),
    diet: text(user.diet, 60),
  };
}

// The chat history in Gemini's format: user -> "user", bot -> "model".
// Meal cards the bot showed are added as text, so "log it" knows which meal it was.
function toContents(messages) {
  const contents = [];
  for (const message of messages) {
    const role = message.role === 'user' ? 'user' : 'model';
    let content = text(message.text, MAX_TEXT);
    if (Array.isArray(message.meals) && message.meals.length) {
      const cards = message.meals
        .slice(0, 3)
        .map((meal, index) => `${index + 1}) ${text(meal.name, 60)} (${text(meal.type, 10)}): ${number(meal.calories)} kcal, P ${number(meal.protein)} C ${number(meal.carbs)} F ${number(meal.fats)}`)
        .join('; ');
      content += `\n[Meal cards shown: ${cards}]`;
    }
    if (!content) continue;
    // Gemini wants turns to take turns: join two messages in a row from the same side
    const last = contents[contents.length - 1];
    if (last?.role === role) last.parts[0].text += `\n${content}`;
    else contents.push({ role, parts: [{ text: content }] });
  }
  while (contents[0]?.role === 'model') contents.shift(); // the chat must start with the user
  return contents;
}

// Which language to answer in, from the user's new message:
// Arabic letters, or Franco-Arabic (Latin letters with 2, 3, 5, 7 or 8 inside words, like "3esh", "ma7shy") -> Egyptian Arabic.
function replyLanguage(message) {
  if (/[\u0600-\u06FF]/.test(message)) return 'arabic';
  const franco = message
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((word) => /[a-z]/.test(word) && /[2357-9]/.test(word) && !/^\d+(\.\d+)?(g|kg|ml|mg|kcal|cal|x|am|pm|st|nd|rd|th|min|mins|h|hr|hrs)$/.test(word));
  return franco ? 'arabic' : 'english';
}

// ---------- "And also..." ----------
// "I had eggs and toast for breakfast" -> card. Then "and also a banana":
// - the card isn't logged yet -> one card with everything (the code makes sure, even if the AI gives the banana alone)
// - the meal is already logged -> the AI sends add_to_meal, and we add the new total to the reply

const ALSO = /\b(also|too|as well|plus)\b|وكمان|كمان|kaman|kman/i;
const mealWordsEn = { breakfast: 'breakfast', lunch: 'lunch', dinner: 'dinner', snack: 'snack' };
const mealWordsAr = { breakfast: 'فطارك', lunch: 'غداك', dinner: 'عشاك', snack: 'السناك' };

function totalLine(type, calories, arabic) {
  return arabic ? `إجمالي ${mealWordsAr[type]} دلوقتي: ${calories} سعر` : `Total for your ${mealWordsEn[type]} now: ${calories} kcal`;
}

// Two cards -> one (numbers added up)
function mergeCards(first, second) {
  const sum = (key) => (first[key] ?? 0) + (second[key] ?? 0);
  return {
    ...first,
    name: `${first.name} + ${second.name}`.slice(0, 60),
    description: [first.description, second.description].filter(Boolean).join(', ').slice(0, 200),
    exact: first.exact && second.exact,
    calories: sum('calories'),
    caloriesMin: sum('caloriesMin'),
    caloriesMax: sum('caloriesMax'),
    protein: sum('protein'),
    carbs: sum('carbs'),
    fats: sum('fats'),
  };
}

// What was added to a logged meal. The AI sometimes sends the whole meal (old food + the new food)
// instead of only the new food: then we take away the meal that's already logged, so it isn't counted twice.
function addedPart(card, target) {
  const firstWord = String(target.name ?? '').toLowerCase().split(/[\s,+]+/)[0];
  const wholeMeal = card.calories >= target.calories && firstWord && card.name.toLowerCase().includes(firstWord);
  if (!wholeMeal) {
    return { name: card.name, calories: card.calories, protein: card.protein, carbs: card.carbs, fats: card.fats };
  }
  const minus = (key) => Math.max(0, (card[key] ?? 0) - (target[key] ?? 0));
  const newName = card.name.split(/\s+(?:and|\+|&|with)\s+|,\s*/i).pop() || card.name; // "Oats, Coffee and Apple" -> "Apple"
  return { name: newName, calories: minus('calories'), protein: minus('protein'), carbs: minus('carbs'), fats: minus('fats') };
}

function handleAlso(result, { newText, previousBot, todayMeals, arabic }) {
  if (!ALSO.test(newText)) return result;

  // Already logged -> add_to_meal: say the new total of that meal
  if (result.action.type === 'add_to_meal') {
    const target = todayMeals.find((meal) => meal.id === result.action.mealId);
    const card = result.meals[result.action.mealIndex];
    if (target && card) {
      result.action.added = addedPart(card, target);
      result.reply += `\n\n${totalLine(target.type, target.calories + result.action.added.calories, arabic)}`;
    }
    return result;
  }

  // Not logged yet -> one card with everything
  const previous = previousBot?.meals?.length === 1 ? previousBot.meals[0] : null;
  const isLogged = previous && todayMeals.some((meal) => meal.name === previous.name && Math.abs(meal.calories - previous.calories) <= 5);
  const newIndex = result.meals.findIndex((meal) => meal.source === 'eaten');
  if (!previous || previous.source === 'suggestion' || isLogged || newIndex === -1) return result;

  const fresh = result.meals[newIndex];
  // The AI already merged them (its card has at least the old calories + more) -> keep it
  const merged = fresh.calories > previous.calories && fresh.name.includes(previous.name.split(' ')[0]) ? fresh : mergeCards(previous, fresh);
  merged.type = previous.type;
  result.meals = [merged];
  if (result.action.type === 'add_meal') result.action = { ...result.action, mealIndex: 0, mealType: merged.type };
  result.reply += `\n\n${totalLine(merged.type, merged.calories, arabic)}`;
  return result;
}

// ---------- Rules the code makes sure of (the AI sometimes forgets them) ----------

// Meal words the user can say: "for breakfast", "فطرت", "اتغديت", "3asha"...
const MEAL_WORDS = /\b(breakfast|lunch|dinner|supper|snack|brunch)\b|فطار|فطور|فطرت|غدا|غداء|اتغديت|عشا|عشاء|اتعشيت|سناك|تصبيره|تصبيرة|\b(fetar|fatar|ghada|gheda|3asha|snak)\b/i;

// Which meal it is from the time, when the user didn't say: the closest usual meal time within 2.5 hours, otherwise a snack
function mealTypeByTime(now, mealTimes) {
  const clock = String(now).match(/(\d{1,2}):(\d{2})/);
  if (!clock) return null;
  const minutes = Number(clock[1]) * 60 + Number(clock[2]);
  let best = 'snack';
  let bestGap = 150;
  for (const type of ['breakfast', 'lunch', 'dinner']) {
    const [h, m] = String(mealTimes[type] ?? '').split(':').map(Number);
    if (!Number.isFinite(h)) continue;
    const gap = Math.abs(minutes - (h * 60 + (m || 0)));
    if (gap <= bestGap) {
      best = type;
      bestGap = gap;
    }
  }
  return best;
}

function fixMealTypes(result, { texts, user }) {
  if (texts.some((t) => MEAL_WORDS.test(t))) return result; // the user named the meal: keep it
  const byTime = mealTypeByTime(user.now, user.mealTimes);
  if (!byTime) return result;
  for (const card of result.meals) {
    // Snack-like food the AI marked as a snack stays a snack; a main meal follows the time
    if (card.source === 'eaten' && card.type !== 'snack') card.type = byTime;
  }
  if (result.action.type === 'add_meal' && result.meals[result.action.mealIndex]) {
    result.action.mealType = result.meals[result.action.mealIndex].type;
  }
  return result;
}

// "How many calories are in...?" is a question, not a meal: no card, no Log button
const QUESTION = /\b(how many|how much|calories (in|of)|is .+ healthy|what about)\b|\?|؟|كام سعر|كم سعر|فيها كام|فيه كام|عدد السعرات/i;
const ATE = /\b(i ate|i had|i've had|i've eaten|i just ate|ate|had|eaten|log|add|save)\b|اكلت|أكلت|كلت|فطرت|اتغديت|اتعشيت|شربت|سجل|ضيف|احفظ|\b(kalt|akalt|sagel|sgl)\b/i;
function dropQuestionCards(result, text, hasPhoto) {
  if (hasPhoto || result.action.type !== 'none' || !QUESTION.test(text) || ATE.test(text)) return result;
  result.meals = result.meals.filter((meal) => meal.source !== 'eaten');
  return result;
}

// "Actually I only ate 1 egg" after the meal was logged: update that meal, never log it a second time
const CORRECTION = /\b(actually|update|correct|change|fix|instead|i meant|sorry|wrong|mistake)\b|عدل|عدّل|غير|غيّر|صحح|غلط|قصدي|آسف|اسف|سوري|\b(3adel|ghayar|sorry)\b/i;
function handleCorrection(result, { newText, previousBot, todayMeals }) {
  if (!CORRECTION.test(newText) || result.action.type === 'add_to_meal' || result.action.type === 'update_meal') return result;
  const card = result.action.type === 'add_meal' ? result.meals[result.action.mealIndex] : result.meals.find((m) => m.source === 'eaten');
  const previous = previousBot?.meals?.find((meal) => meal);
  if (!card || !previous) return result;
  // The meal from the last answer that was logged today (same name and calories)
  const logged = [...todayMeals].reverse().find((meal) => meal.name === previous.name && Math.abs(meal.calories - previous.calories) <= 5);
  if (!logged) return result;
  card.type = logged.type;
  result.action = { type: 'update_meal', mealIndex: result.meals.indexOf(card), mealId: logged.id };
  return result;
}

router.post('/', async (req, res, next) => {
  try {
    // 1. Check what the app sent
    const { messages, user, mimeType = 'image/jpeg' } = req.body ?? {};
    const { image } = req.body ?? {};
    // Up to 3 photos in one message: images = [{ data, mimeType }] (the old single "image" still works)
    const photos = (Array.isArray(req.body?.images) ? req.body.images : image ? [{ data: image, mimeType }] : [])
      .slice(0, 3)
      .map((photo) => ({ data: String(photo?.data ?? '').replace(/^data:[^;]+;base64,/, ''), mimeType: photo?.mimeType || 'image/jpeg' }))
      .filter((photo) => photo.data);
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new AIError(400, 'no_message', 'Send a message.');
    }
    const recent = messages.slice(-MAX_MESSAGES);
    const newMessage = recent[recent.length - 1];
    if (newMessage?.role !== 'user' || (!text(newMessage.text, MAX_TEXT) && photos.length === 0)) {
      throw new AIError(400, 'no_message', 'Send a message.');
    }
    if (String(newMessage.text ?? '').length > MAX_TEXT) {
      throw new AIError(400, 'message_too_long', `Keep messages under ${MAX_TEXT} characters.`);
    }

    const contents = toContents(recent);
    if (contents.length === 0 || contents[contents.length - 1].role !== 'user') contents.push({ role: 'user', parts: [{ text: '(photo)' }] });

    // Photos in the chat go with the new message
    if (photos.reduce((sum, photo) => sum + photo.data.length, 0) > MAX_PHOTO_CHARS) {
      throw new AIError(400, 'photo_too_big', 'The photos are too big. Try fewer or smaller ones.');
    }
    for (const photo of [...photos].reverse()) {
      if (!PHOTO_TYPES.includes(photo.mimeType)) throw new AIError(400, 'bad_photo_type', 'Use a JPG, PNG, WEBP or HEIC photo.');
      contents[contents.length - 1].parts.unshift({ inlineData: { mimeType: photo.mimeType, data: photo.data } });
    }

    // 2. Ask Gemini
    const started = Date.now();
    const cleanedUser = cleanUser(user);

    // The language rule, made sure by the code (the AI sometimes forgets it)
    const language =
      replyLanguage(String(newMessage.text ?? '')) === 'arabic'
        ? '\n\nIMPORTANT: The user wrote in Arabic. Write "reply" in Egyptian Arabic (Arabic letters). Meal card names stay in English.'
        : '\n\nIMPORTANT: The user wrote in English. Write "reply" in English.';
    const { data, model } = await askGemini('chat', {
      systemInstruction: chatInstructions(cleanedUser) + language,
      schema: chatSchema,
      contents,
      temperature: 0.3, // low, so the same food gets the same numbers
    });

    // 3. Check the answer and send it
    let result = validateChat(data, cleanedUser.todayMeals.map((meal) => meal.id).filter(Boolean));
    const previousBot = [...recent.slice(0, -1)].reverse().find((message) => message.role !== 'user');
    result = handleAlso(result, {
      newText: String(newMessage.text ?? ''),
      previousBot,
      todayMeals: cleanedUser.todayMeals,
      arabic: replyLanguage(String(newMessage.text ?? '')) === 'arabic',
    });
    const previousUser = [...recent.slice(0, -1)].reverse().find((message) => message.role === 'user');
    result = handleCorrection(result, { newText: String(newMessage.text ?? ''), previousBot, todayMeals: cleanedUser.todayMeals });
    result = dropQuestionCards(result, String(newMessage.text ?? ''), photos.length > 0);
    result = fixMealTypes(result, { texts: [String(newMessage.text ?? ''), String(previousUser?.text ?? '')], user: cleanedUser });
    console.log(`[chat] ${model} · ${Date.now() - started} ms · ${result.meals.length} meal cards · action: ${result.action.type}`);
    res.json({ ...result, model });
  } catch (error) {
    if (error instanceof AIError) return res.status(error.status).json(error.toJSON());
    next(error);
  }
});

export default router;

export { handleAlso, handleCorrection, dropQuestionCards, fixMealTypes, mealTypeByTime }; // exported for quick tests
