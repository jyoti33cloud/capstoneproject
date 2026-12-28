import { useRef, useState } from 'react';
import { UtensilsCrossed, GlassWater, Car, BedDouble, Lightbulb, Volume2 } from 'lucide-react';
import Layout from '../components/Layout';
import { useLang } from '../context/LangContext';

// audioNe: pre-recorded Nepali clips (most browsers have no Nepali TTS voice).
// WAV is used because every browser can decode it (some Chromium builds lack AAC/MP3).
// Replace the files in public/audio/ne/ with a native speaker's recording anytime (same names).
const CARDS = [
  { key: 'aac_eat',   icon: UtensilsCrossed, en: 'Eat',   ne: 'खानु',  speakEn: 'I want to eat',   speakNe: 'मलाई खानु छ',  audioNe: '/audio/ne/aac_eat.wav' },
  { key: 'aac_drink', icon: GlassWater,      en: 'Drink', ne: 'पिउनु', speakEn: 'I want to drink', speakNe: 'मलाई पिउनु छ', audioNe: '/audio/ne/aac_drink.wav' },
  { key: 'aac_play',  icon: Car,             en: 'Play',  ne: 'खेल्नु', speakEn: 'I want to play',  speakNe: 'मलाई खेल्नु छ', audioNe: '/audio/ne/aac_play.wav' },
  { key: 'aac_sleep', icon: BedDouble,       en: 'Sleep', ne: 'सुत्नु', speakEn: 'I want to sleep', speakNe: 'मलाई सुत्नु छ', audioNe: '/audio/ne/aac_sleep.wav' },
];

function speakWithSynth(text, voiceLang) {
  if (typeof window === 'undefined' || !window.speechSynthesis) return;

  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    if (voiceLang === 'ne') {
      // Prefer a Nepali voice; otherwise a Hindi voice reads Devanagari far better than an English one
      const voices = window.speechSynthesis.getVoices();
      const v = voices.find((x) => x.lang?.startsWith('ne')) || voices.find((x) => x.lang?.startsWith('hi'));
      if (v) u.voice = v;
      u.lang = v?.lang || 'ne-NP';
    } else {
      u.lang = 'en-US';
    }
    u.rate = 0.9;
    window.speechSynthesis.speak(u);
  } catch (_e) {
    // Speech synthesis not supported - fail silently
  }
}

export default function AACTool() {
  const { t, lang } = useLang();
  const [active, setActive] = useState(null);
  // Voice language follows the app language until the user picks one here
  const [voiceChoice, setVoiceChoice] = useState(null);
  const voice = voiceChoice ?? (lang === 'ne' ? 'ne' : 'en');
  const audioRef = useRef(null);

  function speak(card) {
    setActive(card.key);
    setTimeout(() => setActive(null), 600);

    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }

    if (voice === 'ne') {
      if (typeof window !== 'undefined' && window.speechSynthesis) window.speechSynthesis.cancel();
      const audio = new Audio(card.audioNe);
      audioRef.current = audio;
      audio.play().catch((err) => {
        console.warn('AAC: Nepali clip could not play, using speech synthesis instead', err);
        speakWithSynth(card.speakNe, 'ne');
      });
    } else {
      speakWithSynth(card.speakEn, 'en');
    }
  }

  return (
    <Layout>
      <h1 className="text-3xl font-bold text-slate-900">{t('aac_title')}</h1>
      <p className="text-slate-600 mt-1 mb-4">{t('aac_subtitle')}</p>

      <div className="flex items-center gap-2 mb-6">
        <Volume2 size={20} className="text-brand-600" />
        <div className="inline-flex rounded-full border border-slate-200 bg-white p-1">
          {[
            { id: 'en', label: 'English' },
            { id: 'ne', label: 'नेपाली' },
          ].map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setVoiceChoice(opt.id)}
              aria-pressed={voice === opt.id}
              className={`px-4 py-1.5 rounded-full text-sm font-semibold transition ${
                voice === opt.id ? 'bg-brand-600 text-white' : 'text-slate-600 hover:text-brand-700'
              } ${opt.id === 'ne' ? 'np' : ''}`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4 mb-6">
        {CARDS.map((c) => {
          const Icon = c.icon;
          const isActive = active === c.key;
          return (
            <button
              key={c.key}
              onClick={() => speak(c)}
              className={`bg-white rounded-2xl border-2 p-6 flex flex-col items-center justify-center aspect-square transition shadow-card ${
                isActive ? 'border-brand-600 bg-brand-50 scale-95' : 'border-slate-200 hover:border-brand-300'
              }`}
            >
              <Icon size={64} className="text-brand-600 mb-3" strokeWidth={2} />
              <p className="text-2xl font-bold text-slate-900">{c.en}</p>
              <p className="np text-base text-slate-500 mt-0.5">{c.ne}</p>
            </button>
          );
        })}
      </div>

      <div className="bg-blue-50/60 rounded-2xl p-4 flex items-center gap-4 border border-blue-100">
        <div className="w-14 h-14 rounded-xl bg-white flex items-center justify-center flex-none">
          <Lightbulb size={26} className="text-amber-500" />
        </div>
        <div className="flex-1">
          <p className="font-semibold text-brand-700">{t('aac_help_title')}</p>
          <p className="text-sm text-slate-600 mt-0.5">{t('aac_help_body')}</p>
        </div>
      </div>
    </Layout>
  );
}
