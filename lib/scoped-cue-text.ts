/** A conservative leakage floor, not semantic review. NFKC, format and
 * punctuation removal catch common script, spacing and punctuation variants. */
export function cueContainsAnswer(cue:string, terms:readonly string[]):boolean {
  const normal=(value:string)=>value.normalize("NFKC").toLocaleLowerCase("und").replace(/[^\p{L}\p{N}]/gu, "");
  const haystack=normal(cue);
  return terms.some(term=>{
    if(typeof term!=="string" || !term.trim())return false;
    const needle=normal(term);
    if(!needle)return false;
    if(needle.length>1 || /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(needle))return haystack.includes(needle);
    return new RegExp(`(?:^|[^\\p{L}\\p{N}])${needle}(?:$|[^\\p{L}\\p{N}])`,"u").test(cue.normalize("NFKC").toLocaleLowerCase("und"));
  });
}
