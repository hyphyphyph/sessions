const RULES: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted private key]'],
  [/\b(sk-ant-|sk-proj-|sk-|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xox[abprs]-|npm_)[A-Za-z0-9_-]{16,}/g, '$1[redacted]'],
  [/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, '$1[redacted]'],
  [/\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/g, '[redacted token]'],
  [/(\b(?:authorization|proxy-authorization)\s*:\s*(?:bearer|basic)\s+)[^\s'"]+/gi, '$1[redacted]'],
  [/(:\/\/[^\s:/@]+:)[^\s@/]+@/g, '$1[redacted]@'],
  [/([?&](?:access_token|token|api_key|key|signature|code)=)[^&\s'"]{8,}/gi, '$1[redacted]'],
]
const CONTROL = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g
export function clean(s: string) { let r = s.replace(CONTROL, ''); for (const [a, b] of RULES) r = r.replace(a, b); return r }
export const hasSecret = (s: string) => /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(s) || /\b(sk-ant-|sk-proj-|ghp_|gho_|ghs_|github_pat_|glpat-)[A-Za-z0-9_-]{20,}/.test(s) || /\b(AKIA|ASIA)[A-Z0-9]{16}\b/.test(s)
/** Keeps head and tail: failures are usually explained at the end. */
export function bound(s: string, max: number) { return s.length <= max ? s : s.slice(0, max * 0.4) + `\n… ${s.length - max} characters omitted …\n` + s.slice(s.length - max * 0.6) }

/** Batches streamed text and only releases whole words, so a credential split across deltas is still caught. */
export class TextBatch {
  private buf = new Map<string, string>(); private timer?: NodeJS.Timeout
  constructor(private out: (item: string, delta: string) => void, private ms = 120) {}
  push(item: string, s: string) { for (const k of this.buf.keys()) if (k !== item) this.flush(true); this.buf.set(item, (this.buf.get(item) ?? '') + s); this.timer ??= setTimeout(() => { this.timer = undefined; this.flush(false) }, this.ms) }
  flush(all: boolean) {
    for (const [k, v] of this.buf) {
      const open = v.lastIndexOf('-----BEGIN'), word = Math.max(v.lastIndexOf(' '), v.lastIndexOf('\n')) + 1
      const end = open < 0 ? null : v.slice(open).match(/-----END [A-Z ]*-----/)
      // Never cut inside a key block, including between the words of its END marker.
      let cut = all || v.length > 20_000 ? v.length : open < 0 ? word : end ? Math.max(word, open + end.index! + end[0].length) : open
      if (!all && /authorization\s*:\s*\S*\s*$/i.test(v.slice(0, cut))) cut = v.slice(0, cut).search(/\S*authorization\s*:\s*\S*\s*$/i)
      if (cut > 0) this.out(k, clean(v.slice(0, cut)))
      if (cut < v.length) this.buf.set(k, v.slice(cut)); else this.buf.delete(k)
    }
    if (all && this.timer) { clearTimeout(this.timer); this.timer = undefined }
    else if (this.buf.size) this.timer ??= setTimeout(() => { this.timer = undefined; this.flush(false) }, this.ms)
  }
}
