# -*- coding: utf-8 -*-
import json, re, pathlib
p=pathlib.Path(__file__).resolve().parent
text=(p/'README.md').read_text(); data=json.loads((p/'sentence-spans-candidate.json').read_text()); examples=re.findall(r'^- (?:A2|B1)：(.*?)／(.*?)／(.*?)$', text, re.M)
assert len(examples)==10 and len(data['sentences'])==20
for i,(en,ja,zh) in enumerate(examples):
 for n,target in enumerate((en,ja)):
  row=data['sentences'][2*i+n]; assert row['language']==('en','ja')[n]
  assert row['text']==target==''.join(x['text'] for x in row['spans'])
  taps=[x for x in row['spans'] if x['clickable']]; assert 2<=len(taps)<=8
  for x in taps:
   assert all(x['gloss'].get(k) for k in ('zh-Hant','ja','en'))
   if n==1: assert re.fullmatch('[ぁ-ゖー]+',x.get('kana',''))
   else: assert 'kana' not in x
  assert all(set(x)=={'text','clickable'} for x in row['spans'] if not x['clickable'])
print('20 exact sentence reconstructions, 2–8 taps and gloss/kana structure verified; semantics remain pending')
