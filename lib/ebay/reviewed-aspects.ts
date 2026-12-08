/** Parse reviewed values exactly as publication does, without cleaning away seller edits. */
export function parseReviewedAspects(specifics: Record<string,string> = {}): Record<string,string[]> {
  return Object.fromEntries(Object.entries(specifics).filter(([,value])=>value.trim())
    .map(([name,value])=>[name,value.split(" | ").map(part=>part.trim())]));
}
