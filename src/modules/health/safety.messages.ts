import type { LocalizedText } from '../../core/http/locale.js';
import type { Referral } from '../../engine/vocab.js';

/** What the app tells the user for each referral the safety screening produces. */
export const REFERRAL_MESSAGES: Record<Referral, LocalizedText> = {
  doctor: {
    en: 'Please check with your doctor before starting or changing an exercise or diet programme.',
    hi: 'कोई भी व्यायाम या डाइट प्रोग्राम शुरू करने या बदलने से पहले अपने डॉक्टर से सलाह लें।',
  },
  obstetrician: {
    en: "During pregnancy and after delivery, follow your obstetrician's advice on exercise and food.",
    hi: 'गर्भावस्था के दौरान और प्रसव के बाद व्यायाम और खान-पान पर अपनी स्त्री रोग विशेषज्ञ की सलाह मानें।',
  },
  mental_health: {
    en: 'Support is available. Tele-MANAS is free and open 24×7: call 14416 or 1-800-891-4416.',
    hi: 'मदद उपलब्ध है। टेली-मानस मुफ़्त है और 24×7 खुला है: 14416 या 1-800-891-4416 पर कॉल करें।',
  },
};

export const CLEARANCE_MESSAGE: LocalizedText = {
  en: 'Some of your answers mean a doctor should clear you before vigorous exercise. Until then, your plan stays at low intensity.',
  hi: 'आपके कुछ जवाबों के अनुसार ज़ोरदार व्यायाम से पहले डॉक्टर की अनुमति ज़रूरी है। तब तक आपकी योजना हल्की तीव्रता की रहेगी।',
};
