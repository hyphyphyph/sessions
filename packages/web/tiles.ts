/** Two letters for each project, all different as far as possible. Earlier ones keep theirs when another is added. */
export function tiles(list: { id: string; name: string; createdAt: number }[]): Map<string, string> {
  const out = new Map<string, string>(), taken = new Set<string>()
  for (const x of [...list].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))) {
    const words = x.name.match(/[\p{L}\p{N}]+/gu) ?? ['?'], all = [...words.join('')], first = all[0]!
    const wanted = [...(words.length > 1 ? [first + [...words[1]!][0]!] : []), ...all.slice(1).map((c) => first + c), first].map((s) => s[0]!.toUpperCase() + s.slice(1).toLowerCase())
    const t = wanted.find((w) => !taken.has(w)) ?? wanted[0]!
    taken.add(t); out.set(x.id, t)
  }
  return out
}
