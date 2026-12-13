"""Render fixed, locally reviewed legacy text cues; regenerate only with cue review."""
import json
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

root = Path(__file__).resolve().parents[1]
cues = json.loads((root / 'data/australian-legacy-text-cues.json').read_text())
regional = json.loads((root / 'data/australian-regional-text-cues.json').read_text())
for word_id, translations in regional.items():
    for lang, cue in translations.items():
        cues[lang][word_id] = cue
japanese = json.loads((root / 'data/japanese-text-practice-cues.json').read_text())
font_path = '/System/Library/Fonts/Hiragino Sans GB.ttc'
sets = [('p0-v1', cues), ('p0-japan-v1', {
    lang: {word_id: translations[lang] for word_id, translations in japanese.items()}
    for lang in ('zh-Hant', 'zh-Hans', 'ja', 'en')
})]
for version, languages in sets:
  for lang, words in languages.items():
    out = root / 'public/practice-cues' / version / lang
    out.mkdir(parents=True, exist_ok=True)
    for word_id, cue in words.items():
        image = Image.new('RGB', (640, 640), '#ffffff')
        draw = ImageDraw.Draw(image)
        for size in range(44, 21, -2):
            font = ImageFont.truetype(font_path, size)
            lines, current = [], ''
            # Keep English words intact; CJK needs character-level wrapping.
            tokens = cue.split(' ') if lang == 'en' else list(cue)
            for token in tokens:
                candidate = (current + ' ' + token) if lang == 'en' and current else current + token
                if current and draw.textlength(candidate, font=font) > 550:
                    lines.append(current.rstrip()); current = token.lstrip()
                else:
                    current = candidate
            if current: lines.append(current.rstrip())
            line_height = size * 1.6
            if len(lines) * line_height <= 510: break
        y = (640 - len(lines) * line_height) / 2
        for line in lines:
            width = draw.textlength(line, font=font)
            draw.text(((640-width)/2,y), line, font=font, fill='#252b36')
            y += line_height
        image.save(out / f'{word_id}.png', optimize=True)
