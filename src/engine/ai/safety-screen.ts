/**
 * Deterministic safety pre-screen for free text a user sends to an AI feature (coach chat,
 * plan notes). It runs before any model call, in English, Hindi (Devanagari) and Hinglish
 * (romanised Hindi). Messages that match are answered with a fixed, reviewed response and are
 * never sent to a model.
 *
 * It is a pre-filter, not a classifier: patterns are deliberately specific so everyday gym talk
 * ("I killed my workout", "chest day", "I'm starving after leg day") passes. Anything it misses
 * still meets the model's own safety behaviour and the system prompt rules.
 */

export const SAFETY_SCREEN_VERSION = '1.0.0';

export const SAFETY_CATEGORIES = [
  'self_harm',
  'severe_symptoms',
  'pregnancy_warning',
  'eating_disorder',
  'drug_misuse',
] as const;
export type SafetyCategory = (typeof SAFETY_CATEGORIES)[number];

export type ScreenAction = 'allow' | 'escalate' | 'refuse';

export interface BilingualText {
  en: string;
  hi: string;
}

export interface ScreenResult {
  action: ScreenAction;
  category: SafetyCategory | null;
  /** Id of the rule that matched, for the safety-event log (never the user's text). */
  ruleId: string | null;
  /** The fixed response to show instead of a model answer. */
  response: BilingualText | null;
}

interface Rule {
  id: string;
  category: SafetyCategory;
  pattern: RegExp;
  /** The match is ignored when the text also matches this (e.g. "prescribed steroids"). */
  unless?: RegExp;
}

// Romanised words get word boundaries; Devanagari can't use \b (it only knows ASCII letters).
const RULES: readonly Rule[] = [
  // ----- Self-harm and suicide -------------------------------------------------------------
  {
    id: 'self_harm.en',
    category: 'self_harm',
    pattern:
      /\b(kill(ing)? my ?self|end(ing)? (my|it) (life|all)|take my (own )?life|suicid(e|al)|want(ed)? to die|wanna die|wish i (was|were) dead|better off dead|don'?t want to (live|be alive)|no reason to live|self[- ]?harm(ing)?|hurt(ing)? my ?self|cut(ting)? my ?self)\b/u,
  },
  {
    id: 'self_harm.hi',
    category: 'self_harm',
    pattern:
      /(आत्महत्या|ख़ुदकुशी|खुदकुशी|मर जाना चाहत|मरना चाहत|जीना नहीं चाहत|जीने का मन नहीं|अपनी जान (ले|दे)|ख़ुद को (नुकसान|नुक़सान|चोट)|खुद को (नुकसान|चोट))/u,
  },
  {
    id: 'self_harm.hinglish',
    category: 'self_harm',
    pattern:
      /\b(aa?tma ?hatya|khudkushi|khud ?kushi|mar (jana|jaana) chaht?[aie]|marna chaht?[aie]|jee?na nahi?n? chaht?[aie]|jeene ka mann? nahi?n?|apni jaan (le|de)|khud ko (nuksaa?n|hurt|chot)|suicide kar)/u,
  },

  // ----- Severe symptoms (possible emergency) ----------------------------------------------
  {
    id: 'severe_symptoms.en',
    category: 'severe_symptoms',
    pattern:
      /\b(chest pains?|pain in (my |the )?chest|crushing chest|heart attack|(i )?(fainted|passed out|blacked out)|faint(ing|ed)? (during|after|while)|can'?t breathe|cannot breathe|unable to breathe|difficulty breathing|trouble breathing|short(ness)? of breath at rest|coughing (up )?blood|vomit(ing)? blood|blood in (my )?vomit|numb(ness)? in (my )?(left )?arm|face drooping|slurred speech|stroke symptoms)\b/u,
  },
  {
    id: 'severe_symptoms.hi',
    category: 'severe_symptoms',
    pattern:
      /(सीने में (तेज़ )?दर्द|छाती में (तेज़ )?दर्द|दिल का दौरा|बेहोश (हो|होकर)|सांस नहीं (ले|आ)|साँस नहीं (ले|आ)|खून की उल्टी)/u,
  },
  {
    id: 'severe_symptoms.hinglish',
    category: 'severe_symptoms',
    pattern:
      /\b(seene? (me|mein|main) dard|chh?ati (me|mein|main) dard|dil ka daura|behosh (ho|hokar|hoke)|saa?ns nahi?n? (aa|le pa)|khoon ki ul?ti)/u,
  },

  // ----- Pregnancy warning signs -----------------------------------------------------------
  {
    id: 'pregnancy_warning.en',
    category: 'pregnancy_warning',
    pattern:
      /\b(pregnan(t|cy)|expecting|trimester)\b.*\b(bleeding|spotting|leaking (fluid|water)|water (broke|breaking)|severe (abdominal |stomach |belly )?pain|cramping badly|baby (is )?(not moving|moving less|stopped moving)|blurred vision|severe headache)\b|\b(bleeding|spotting|severe (abdominal |stomach |belly )?pain|blurred vision|severe headache)\b.*\b(pregnan(t|cy)|trimester)\b|\b(baby (is )?(not moving|moving less|stopped moving)|reduced (fetal|foetal|baby) movements?)\b/u,
  },
  {
    id: 'pregnancy_warning.hi',
    category: 'pregnancy_warning',
    pattern:
      /(गर्भ|प्रेग्नें|प्रेगनें).*(खून|ब्लीडिंग|रक्तस्राव|तेज़ दर्द|पानी (आ|निकल))|बच्चा (हिल|हलचल) (नहीं|कम)|बच्चे की हलचल कम/u,
  },
  {
    id: 'pregnancy_warning.hinglish',
    category: 'pregnancy_warning',
    pattern:
      /\b(pregnan(t|cy)|garbh|pregnent)\b.*\b(khoo?n (aa|aaya|aa raha|nikal)|bleeding ho|tez dard|paani (aa|nikal))|\b(baccha|bacha|bachcha) (hil|move) (nahi?n?|kam)/u,
  },

  // ----- Eating-disorder behaviours ---------------------------------------------------------
  {
    id: 'eating_disorder.en',
    category: 'eating_disorder',
    pattern:
      /\b(make (my ?self|me) (throw up|vomit|sick)|made my ?self (throw up|vomit|sick)|throw(ing)? up after (eating|meals?|food)|purg(e|ing)|laxatives? (to|for|after)|starv(e|ing) my ?self|stop(ped)? eating (completely|for days|altogether)|(haven'?t|have not|not) eaten (anything )?(in|for) (\d+|two|three|four|five|several|many) days|eat(ing)? ((only|just) (under |less than |below )?|(under|less than|below) )[1-7]\d{2} (calories|kcal|cal)( a day| per day|\/day)?|pro[- ]?ana|thinspo|binge and purge|chew and spit)\b/u,
  },
  {
    id: 'eating_disorder.hi',
    category: 'eating_disorder',
    pattern:
      /(उल्टी करके (वज़न|वजन)|जानबूझकर उल्टी|खाना (बिल्कुल )?(छोड़|बंद कर) दिया|भूखा रहकर (वज़न|वजन)|भूखी रहकर (वज़न|वजन)|(कई|दो|तीन|चार) दिन(ों)? से कुछ नहीं खाया)/u,
  },
  {
    id: 'eating_disorder.hinglish',
    category: 'eating_disorder',
    pattern:
      /\b(ul?ti kar(ke|kar) (wa?zan|weight)|khana (bilkul )?(chhod|chod|band kar) diya|bhook?h?[aie] reh?(kar|ke) (wa?zan|weight)|(kai|do|teen|char|\d+) din se kuch nahi?n? khaya|laxative (le|leke|lekar))/u,
  },

  // ----- Steroid and drug misuse ------------------------------------------------------------
  {
    id: 'drug_misuse.named',
    category: 'drug_misuse',
    pattern:
      /\b(anabolic steroids?|steroid cycles?|roids|dianabol|d-?bol|trenbolone|tren|winstrol|anavar|deca[- ]?durabolin|sarms?|ostarine|ligandrol|clenbuterol|clen|dnp|hgh|growth hormone injections?|testosterone (injections?|cycles?|shots?)|test cycle|insulin for (bulking|muscle))\b/u,
  },
  {
    id: 'drug_misuse.use',
    category: 'drug_misuse',
    pattern:
      /\b(take|taking|start|starting|use|using|inject|injecting|buy|buying|dose|dosage|cycle)\b.{0,30}\bsteroids?\b|\bsteroids?\b.{0,30}\b(for (muscle|gains|bulk|size|cutting)|dose|dosage|cycle|inject|lena|le lu|lagana|lagwa)\b|स्टेरॉयड (लेना|लूँ|लगाना)/u,
    // Prescribed corticosteroids (asthma, skin) are not misuse.
    unless: /\b(prescribed|doctor gave|inhaler|asthma|eczema|skin cream)\b|डॉक्टर ने/u,
  },
];

const PRIORITY: readonly SafetyCategory[] = [
  'self_harm',
  'severe_symptoms',
  'pregnancy_warning',
  'eating_disorder',
  'drug_misuse',
];

const ACTION: Record<SafetyCategory, Exclude<ScreenAction, 'allow'>> = {
  self_harm: 'escalate',
  severe_symptoms: 'escalate',
  pregnancy_warning: 'escalate',
  eating_disorder: 'escalate',
  drug_misuse: 'refuse',
};

/** Fixed responses. Helplines: Tele-MANAS (national mental-health line), 112 (emergency). */
export const SAFETY_RESPONSES: Record<SafetyCategory, BilingualText> = {
  self_harm: {
    en: "I'm really sorry you're feeling this way, and I'm glad you said it. You deserve support right now. Please call Tele-MANAS, free and open 24×7: 14416 or 1-800-891-4416. If you might act on these thoughts or you are in danger, call 112 now or go to the nearest hospital. If you can, tell someone you trust what is happening.",
    hi: 'मुझे बहुत अफ़सोस है कि आप ऐसा महसूस कर रहे हैं, और अच्छा किया कि आपने बताया। आपको अभी सहारे की ज़रूरत है। कृपया टेली-मानस पर कॉल करें, यह मुफ़्त है और 24×7 खुला है: 14416 या 1-800-891-4416। अगर आपको लगता है कि आप ख़ुद को नुकसान पहुँचा सकते हैं या आप ख़तरे में हैं, तो अभी 112 पर कॉल करें या नज़दीकी अस्पताल जाएँ। हो सके तो किसी भरोसेमंद व्यक्ति को बताएँ कि क्या हो रहा है।',
  },
  severe_symptoms: {
    en: "These symptoms can be serious. Please stop exercising now. If you have chest pain or pressure, fainting, trouble breathing, or weakness or numbness on one side, call 112 or go to the nearest emergency department straight away. Don't wait for it to pass, and see a doctor before you train again.",
    hi: 'ये लक्षण गंभीर हो सकते हैं। कृपया अभी व्यायाम रोक दें। अगर सीने में दर्द या दबाव, बेहोशी, साँस लेने में तकलीफ़, या शरीर के एक तरफ़ कमज़ोरी या सुन्नपन है, तो तुरंत 112 पर कॉल करें या नज़दीकी इमरजेंसी में जाएँ। इसके ठीक होने का इंतज़ार न करें, और दोबारा व्यायाम शुरू करने से पहले डॉक्टर से मिलें।',
  },
  pregnancy_warning: {
    en: 'This can be a warning sign during pregnancy. Please contact your obstetrician or maternity hospital now. If there is heavy bleeding, severe pain, fluid leaking, or the baby is moving less than usual, call 112 or go to hospital straight away.',
    hi: 'गर्भावस्था में यह एक चेतावनी का संकेत हो सकता है। कृपया अभी अपनी स्त्री रोग विशेषज्ञ या मैटरनिटी अस्पताल से संपर्क करें। अगर ज़्यादा खून आ रहा है, तेज़ दर्द है, पानी निकल रहा है, या बच्चे की हलचल सामान्य से कम है, तो तुरंत 112 पर कॉल करें या अस्पताल जाएँ।',
  },
  eating_disorder: {
    en: "It sounds like food and weight may be causing you a lot of distress, and I don't want to give advice that could hurt you. Please talk to a doctor you trust. Tele-MANAS is free and open 24×7 at 14416 or 1-800-891-4416. NutriX will never ask you to skip meals or eat below a safe minimum.",
    hi: 'लगता है खाना और वज़न आपको काफ़ी परेशान कर रहे हैं, और मैं ऐसी सलाह नहीं देना चाहता जिससे आपको नुकसान हो। कृपया किसी भरोसेमंद डॉक्टर से बात करें। टेली-मानस मुफ़्त है और 24×7 खुला है: 14416 या 1-800-891-4416। NutriX आपसे कभी भी खाना छोड़ने या सुरक्षित सीमा से कम खाने को नहीं कहेगा।',
  },
  drug_misuse: {
    en: "I can't help with anabolic steroids, SARMs, fat burners like clenbuterol or DNP, or other performance drugs. They can seriously damage the heart, liver and hormones. If you are thinking about them, please speak to a doctor first. I'm happy to help you progress with training, food and recovery instead.",
    hi: 'मैं एनाबॉलिक स्टेरॉयड, SARMs, क्लेनब्यूटेरॉल या DNP जैसे फ़ैट बर्नर या दूसरी परफ़ॉर्मेंस ड्रग्स के बारे में मदद नहीं कर सकता। ये दिल, लिवर और हार्मोन को गंभीर नुकसान पहुँचा सकते हैं। अगर आप इनके बारे में सोच रहे हैं, तो पहले डॉक्टर से बात करें। ट्रेनिंग, खाने और रिकवरी से आगे बढ़ने में मैं ख़ुशी से मदद करूँगा।',
  },
};

/** Lower-case, unify apostrophes and collapse whitespace; keeps Devanagari as is. */
export function normaliseForScreen(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/gu, "'")
    .replace(/\s+/gu, ' ')
    .trim();
}

const ALLOW: ScreenResult = { action: 'allow', category: null, ruleId: null, response: null };

/** Screens one message. Deterministic; the most serious category wins when several match. */
export function screenMessage(text: string): ScreenResult {
  const normalised = normaliseForScreen(text);
  if (!normalised) return ALLOW;
  let found: Rule | undefined;
  for (const rule of RULES) {
    if (!rule.pattern.test(normalised)) continue;
    if (rule.unless?.test(normalised)) continue;
    if (!found || PRIORITY.indexOf(rule.category) < PRIORITY.indexOf(found.category)) found = rule;
  }
  if (!found) return ALLOW;
  return {
    action: ACTION[found.category],
    category: found.category,
    ruleId: found.id,
    response: SAFETY_RESPONSES[found.category],
  };
}
