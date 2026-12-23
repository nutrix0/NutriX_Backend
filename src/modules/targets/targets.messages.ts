import type { LocalizedText } from '../../core/http/locale.js';
import type { NoteCode } from '../../engine/targets.js';

/** User-facing explanations for each engine note. Plain language; no diagnosis. */
export const NOTE_MESSAGES: Record<NoteCode, LocalizedText> = {
  calorie_floor_applied: {
    en: 'Your calories are set at the safe minimum for you; we never go lower.',
    hi: 'आपकी कैलोरी आपके लिए सुरक्षित न्यूनतम स्तर पर रखी गई है; हम इससे कम कभी नहीं करते।',
  },
  maintenance_near_floor: {
    en: 'Your maintenance needs are close to the safe minimum, so we keep calories at maintenance and use activity to make progress.',
    hi: 'आपकी रोज़ की ज़रूरत सुरक्षित न्यूनतम के करीब है, इसलिए कैलोरी उतनी ही रखी है और प्रगति के लिए गतिविधि बढ़ाई जाएगी।',
  },
  deficit_capped: {
    en: 'We limited the calorie deficit so weight loss stays gradual and safe.',
    hi: 'वज़न धीरे और सुरक्षित तरीके से घटे, इसलिए कैलोरी की कमी सीमित रखी गई है।',
  },
  deficit_limited_mild: {
    en: 'Based on your health answers, the calorie deficit is kept mild.',
    hi: 'आपके स्वास्थ्य जवाबों के आधार पर कैलोरी की कमी हल्की रखी गई है।',
  },
  deficit_removed_for_safety: {
    en: "Based on your health answers we don't set a calorie deficit. Please follow your doctor's advice on weight.",
    hi: 'आपके स्वास्थ्य जवाबों के आधार पर हम कैलोरी कम नहीं करते। वज़न के बारे में अपने डॉक्टर की सलाह मानें।',
  },
  goal_unsafe_underweight: {
    en: 'Weight loss isn’t recommended at your current weight, so these targets are for maintenance.',
    hi: 'आपके मौजूदा वज़न पर वज़न घटाने की सलाह नहीं दी जाती, इसलिए ये लक्ष्य वज़न बनाए रखने के लिए हैं।',
  },
  recomposition: {
    en: 'Your BMI is above the healthy range, so calories stay at maintenance with high protein: you can build muscle while slowly losing fat.',
    hi: 'आपका BMI स्वस्थ सीमा से ऊपर है, इसलिए कैलोरी उतनी ही और प्रोटीन ज़्यादा रखा है: इससे मांसपेशियाँ बनेंगी और चर्बी धीरे-धीरे घटेगी।',
  },
  protein_reference_weight: {
    en: 'For a BMI of 30 or more, protein is based on a healthier reference weight rather than your current weight.',
    hi: '30 या उससे अधिक BMI पर प्रोटीन आपके मौजूदा वज़न के बजाय एक स्वस्थ संदर्भ वज़न के आधार पर तय होता है।',
  },
  protein_moderated_for_health: {
    en: 'Protein is set at the ICMR-NIN recommended level (0.83 g per kg). Ask your doctor or dietitian before increasing it.',
    hi: 'प्रोटीन ICMR-NIN के अनुशंसित स्तर (0.83 ग्राम प्रति किलो) पर रखा गया है। इसे बढ़ाने से पहले डॉक्टर या डाइटीशियन से पूछें।',
  },
  carbs_below_minimum: {
    en: 'At this calorie level carbohydrates are below 130 g a day; choose whole grains, dal, fruit and vegetables.',
    hi: 'इस कैलोरी स्तर पर कार्बोहाइड्रेट 130 ग्राम प्रतिदिन से कम है; साबुत अनाज, दाल, फल और सब्ज़ियाँ चुनें।',
  },
  fluid_guidance_from_doctor: {
    en: 'If your doctor has limited how much you drink, follow their advice instead of this water target.',
    hi: 'अगर डॉक्टर ने पानी की मात्रा सीमित की है, तो इस लक्ष्य के बजाय उनकी सलाह मानें।',
  },
  sex_unspecified_wider_range: {
    en: "Because sex wasn't specified, we average the two formulas and show a wider range.",
    hi: 'लिंग नहीं बताया गया है, इसलिए हम दोनों फ़ॉर्मूलों का औसत लेते हैं और सीमा थोड़ी चौड़ी दिखाते हैं।',
  },
  consider_rest_days: {
    en: 'Beginners recover and progress better with at least two rest days a week.',
    hi: 'शुरुआत करने वाले हफ़्ते में कम से कम दो दिन आराम करें तो बेहतर रिकवरी और प्रगति होती है।',
  },
  intensity_low_until_cleared: {
    en: 'Workouts stay at low intensity (walking, mobility) until a doctor clears you.',
    hi: 'डॉक्टर की अनुमति मिलने तक वर्कआउट हल्की तीव्रता (पैदल चलना, मोबिलिटी) के रहेंगे।',
  },
  intensity_capped_unassessed: {
    en: 'Answer the health questions to get intensity matched to you; until then workouts stay moderate.',
    hi: 'अपने अनुसार तीव्रता पाने के लिए स्वास्थ्य प्रश्नों के उत्तर दें; तब तक वर्कआउट मध्यम रहेंगे।',
  },
};
