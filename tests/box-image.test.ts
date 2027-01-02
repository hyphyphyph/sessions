// The image of the boxes, built and started as docs/boxes.md says, and what the installer does about Podman. The first part is skipped without Podman; the second never touches the real one.
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { CONTAINERFILE, imageTag } from '../packages/daemon/image.ts'
import { podman, spawnPodman, trouble } from '../packages/daemon/podman.ts'
const RESTRICT = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns'
const why = await trouble(), root = join(import.meta.dirname, '..')
// A name of its own, so that no installation on this machine takes it for its own image. It is kept, and its name says what is in it, so only the first run builds.
const IMAGE = imageTag().replace('jibjarb-box:', 'jibjarb-box-test:'), id = `${process.pid}-${Date.now().toString(36)}`, boxes: string[] = [], dirs: string[] = []

test('another text is another image', () => { expect(imageTag()).toMatch(/^localhost\/jibjarb-box:[0-9a-f]{12}$/); expect(CONTAINERFILE.match(/^FROM .*$/gm)!.every((l) => /@sha256:[0-9a-f]{64}( AS \w+)?$/.test(l))).toBe(true) })

describe.skipIf(!!why)('a box', () => {
  /** Starts one with an empty home. Returns what runs a script in it. */
  async function box(name: string, userns: string, more: string[] = []) {
    const dir = mkdtempSync(join(tmpdir(), 'jibjarb-image-')), c = `jibjarb-image-${name}-${id}`; dirs.push(dir); boxes.push(c)
    const r = await podman(['run', '-d', '--name', c, '--init', '--userns', userns, '--security-opt', 'no-new-privileges', '--cap-drop', 'ALL', '--memory', '4g', '--pids-limit', '2048', '--label', `jibjarb.data=${dir}`, '--label', `jibjarb.thread=${id}`, '-v', `${dir}:/home/agent`, ...more, IMAGE, 'sleep', 'infinity']); expect(r.code).toBe(0)
    const sh = (script: string, shell = ['bash', '-c'], ms = 100_000) => new Promise<string>((ok, no) => {
      const p = spawnPodman(['exec', c, ...shell, 'set -e\n' + script], { stdio: ['ignore', 'pipe', 'pipe'], timeout: ms }); let out = '', err = ''; p.stdout!.on('data', (d) => out += d); p.stderr!.on('data', (d) => err += d)
      p.on('error', no); p.on('close', (code) => code === 0 ? ok(out.trim()) : no(new Error(`${script}\n${out}${err}`.slice(-3000))))
    })
    return { dir, sh }
  }
  let b: Awaited<ReturnType<typeof box>>
  const core = realpathSync(join(realpathSync(join(root, 'node_modules/playwright')), '../playwright-core')), browsers = join(chromium.executablePath(), '../../..')
  beforeAll(async () => {
    const r = !(await podman(['image', 'exists', IMAGE])).code ? { code: 0, out: '' } : await new Promise<{ code: number | null; out: string }>((ok) => { const p = spawnPodman(['build', '-t', IMAGE, '-f', '-'], { stdio: ['pipe', 'pipe', 'pipe'] }); let out = ''; for (const s of [p.stdout!, p.stderr!]) s.on('data', (d) => out = (out + d).slice(-4000)); p.on('error', (e) => ok({ code: 1, out: e.message })); p.on('close', (code) => ok({ code, out })); p.stdin!.on('error', () => {}); p.stdin!.end(CONTAINERFILE) })
    if (r.code) throw new Error(r.out)
    b = await box('main', 'keep-id', ['-v', `${core}:/opt/playwright-core:ro`, '-v', `${browsers}:/opt/browsers:ro`])
  }, 900_000)
  afterAll(async () => { for (const c of boxes) await podman(['rm', '-f', '-t', '0', c]); for (const d of dirs) rmSync(d, { recursive: true, force: true }) }, 60_000)

  test('has its tools, no privileges and a home that is also right for ssh', async () => {
    const tools = 'git git-lfs ssh ssh-keygen gh curl wget jq rg fd file tree less nano python3 pip uv uvx gcc g++ make pkg-config node npm npx pnpm sqlite3 psql ps ss ip rsync zip unzip xz zstd openssl bwrap'
    expect(await b.sh(`for t in ${tools}; do command -v $t >/dev/null || echo "$t"; done`)).toBe('')
    expect(await b.sh('id -u; id -g; getent passwd $(id -u) | cut -d: -f6; echo $HOME; grep -E "^(CapEff|CapBnd|NoNewPrivs)" /proc/self/status | tr -d "\\t"; locale charmap')).toBe([process.getuid!(), process.getgid!(), '/home/agent', '/home/agent', 'CapEff:0000000000000000', 'CapBnd:0000000000000000', 'NoNewPrivs:1', 'UTF-8'].join('\n'))
    // A login shell reads /etc/profile, which sets PATH anew.
    expect(await b.sh('echo $PATH', ['bash', '-lc'])).toBe(await b.sh('echo $PATH')); await b.sh('! command -v sudo; ! touch /usr/local/bin/x 2>/dev/null')
  })
  // What Codex needs for the sandbox around its commands. Ubuntu lets only programs it knows do that.
  test.skipIf(existsSync(RESTRICT) && readFileSync(RESTRICT, 'utf8').trim() === '1')('a sandbox can be made in it', () => b.sh('bwrap --ro-bind / / --dev /dev --unshare-user --unshare-pid --unshare-net true'))
  test.concurrent('a repository can be cloned, committed to and pushed', async () => {
    await b.sh('git init -q --bare origin.git; git clone -q origin.git work 2>/dev/null; cd work; git config user.name Jib; git config user.email jib@example.com; echo hi > a.txt; git lfs track "*.bin" >/dev/null; head -c 1000 /dev/zero > b.bin; git add -A; git commit -qm First; git push -q origin main')
    expect(await b.sh('git -C origin.git log --format=%s main; git -C work lfs ls-files -n')).toBe('First\nb.bin'); expect(readFileSync(join(b.dir, 'work/a.txt'), 'utf8')).toBe('hi\n')
  })
  // These need the network, as building the image does.
  test.concurrent('npm, pnpm, uv and pip install for the agent, without root', async () => {
    await Promise.all([
      b.sh('npm install -g --silent cowsay@1; cowsay hi | grep -q hi'),
      b.sh('mkdir p; cd p; echo "{}" > package.json; pnpm add --silent semver@7; test "$(pnpm exec semver 1.2.3)" = 1.2.3; pnpm add -g --silent rimraf@6; command -v rimraf'),
      b.sh('uv venv -q u; uv pip install -q --python u/bin/python idna; u/bin/python -c "import idna"; uv tool install -q pycowsay; pycowsay hi | grep -q hi'),
      b.sh('python3 -m venv v; v/bin/pip install -q --disable-pip-version-check idna; v/bin/python -c "import idna"; pip install -q --disable-pip-version-check six; python3 -c "import six"'),
      b.sh(`printf '#include <openssl/ssl.h>\\nint main(){return !OPENSSL_VERSION_NUMBER;}' > c.c; gcc c.c -o c $(pkg-config --cflags --libs openssl); ./c`),
    ])
  }, 240_000)
  // With the browser of these tests, because only its libraries and the fonts are in the image.
  test.concurrent('Chromium takes a screenshot', async () => {
    writeFileSync(join(b.dir, 'shot.cjs'), `const { chromium } = require('/opt/playwright-core'); (async () => { const b = await chromium.launch(), p = await b.newPage(); await p.setContent('<h1>Hello 你好 こんにちは 🦉</h1>'); await p.screenshot({ path: 'shot.png' }); await b.close() })()`)
    await b.sh('PLAYWRIGHT_BROWSERS_PATH=/opt/browsers node shot.cjs'); const png = readFileSync(join(b.dir, 'shot.png')); expect(png.subarray(1, 4).toString()).toBe('PNG'); mkdirSync(join(root, 'test-results'), { recursive: true }); writeFileSync(join(root, 'test-results/box-chromium.png'), png)
  }, 120_000)
  test.concurrent('works for any user id', async () => {
    const o = await box('other', 'keep-id:uid=4242,gid=4343'); expect(await o.sh('id -u; getent passwd 4242 | cut -d: -f6; npm config get prefix; python3 -m venv v; v/bin/python -c "print(1)"; git init -q r; ls -d r; npm install -g --silent semver@7; semver 1.2.3')).toBe('4242\n/home/agent\n/home/agent/.local\n1\nr\n1.2.3')
  }, 120_000)
})

describe('the installer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jibjarb-install-')), home = join(dir, 'home'), bin = join(dir, 'bin'), etc = join(dir, 'etc'), run = join(dir, 'run'), log = join(dir, 'log'), me = userInfo().username
  const fake = (name: string, body = '') => { writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> ${log}\n${body}\n`); chmodSync(join(bin, name), 0o755) }, drop = (name: string) => rmSync(join(bin, name), { force: true })
  // Only what is listed can be found, so neither Podman nor systemd of this machine is ever called.
  const real = ['node', 'awk', 'cat', 'chmod', 'cp', 'grep', 'id', 'ls', 'mkdir', 'mv', 'rm', 'sh', 'sha256sum', 'sort', 'timeout'], env = { HOME: home, PATH: bin, XDG_RUNTIME_DIR: run }
  const script = (f: string) => readFileSync(join(root, 'deploy', f), 'utf8').replaceAll('/etc/', etc + '/').replaceAll('__SDK__', '1').replaceAll('__HUB__', 'https://hub.example.com')
  const sh = (f: string, args: string[] = [], more = {}) => { rmSync(log, { force: true }); const r = spawnSync('/bin/sh', ['-s', '--', ...args], { input: script(f), env: { ...env, ...more } }); return { code: r.status, out: r.stdout.toString(), err: r.stderr.toString(), log: existsSync(log) ? readFileSync(log, 'utf8') : '' } }
  const os = (text: string) => writeFileSync(join(etc, 'os-release'), text), ids = (text: string) => { for (const f of ['subuid', 'subgid']) writeFileSync(join(etc, f), text) }
  beforeAll(() => {
    for (const d of [home, bin, etc, run]) mkdirSync(d)
    for (const c of real) { symlinkSync(c === 'node' ? process.execPath : spawnSync('/bin/sh', ['-c', `command -v ${c}`]).stdout.toString().trim(), join(bin, c)) }
    fake('git'); fake('npm'); fake('curl', 'while [ "$1" != -o ]; do shift; done; echo "" > "$2"'); fake('systemctl'); fake('newuidmap'); fake('podman'); ids(`${me}:100000:65536\n`); os('ID=debian\n')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  test('turns the socket on, once', async () => {
    const r = sh('install.sh'); expect(r.code).toBe(0); expect(r.log).toContain('systemctl --user enable --now podman.socket'); expect(r.out).toContain('Podman is ready'); expect(r.log).not.toMatch(/^podman/m)
    expect(readFileSync(join(home, '.config/systemd/user/jibjarb.service'), 'utf8')).toContain('NoNewPrivileges=yes')
    mkdirSync(join(run, 'podman')); const s = createServer(); await new Promise<void>((ok) => s.listen(join(run, 'podman/podman.sock'), ok))
    try { const two = sh('install.sh'); expect(two.out).toContain('Podman is ready'); expect(two.log).not.toContain('podman.socket') } finally { await new Promise((ok) => s.close(ok)) }
  })
  test('says what to run where something is missing, and installs anyway', () => {
    drop('podman')
    for (const [text, want] of [['ID=ubuntu\nID_LIKE=debian\n', 'sudo apt-get install -y podman uidmap'], ['ID=fedora\n', 'sudo dnf install -y podman'], ['ID=arch\n', 'sudo pacman -S --needed podman'], ['ID=gentoo\n', 'package manager of this machine']] as const) { os(text); const r = sh('install.sh'); expect(r.code).toBe(0); expect(r.out).toContain(want); expect(r.out).toContain('systemctl --user enable --now podman.socket'); expect(r.out).toContain('Installed.'); expect(r.log).not.toContain('podman.socket') }
    fake('podman'); ids('somebody:100000:65536\nother:165536:65536\n'); const r = sh('install.sh'); expect(r.code).toBe(0); expect(r.out).toContain(`sudo usermod --add-subuids 231072-296607 --add-subgids 231072-296607 ${me}\n  podman system migrate`); expect(r.out).not.toContain('sudo apt')
    // No session of systemd, as after su.
    ids(`${me}:100000:65536\n`); fake('systemctl', 'exit 1'); const s = sh('install.sh'); expect(s.code).toBe(0); expect(s.out).toContain('\n  systemctl --user enable --now podman.socket\n'); fake('systemctl')
  })
  test('is quiet in an update, also without Podman', () => {
    drop('podman'); const sum = spawnSync('sha256sum', { input: '\n' }).stdout.toString().split(' ')[0]!, r = sh('install.sh', [], { SESSIONS_BUILD: sum }); fake('podman'); expect(r.code).toBe(0); expect(r.err).toBe('')
  })
  test('removes only its own containers and image, and never what is in boxes', () => {
    const data = join(home, '.local/share/sessions'), left = join(data, 'boxes/t1/home/repo'); mkdirSync(left, { recursive: true }); writeFileSync(join(left, 'work.txt'), 'x')
    const mine = `label=jibjarb.data=${data}`; fake('podman', `case "$*" in "ps -aq --filter ${mine}") echo c1; echo c2;; "images -q --filter ${mine}") echo i1; echo i1;; esac`)
    const r = sh('uninstall.sh', ['--purge']); expect(r.code).toBe(0); expect(r.log.split('\n').filter((l) => l.startsWith('podman'))).toEqual([`podman ps -aq --filter ${mine}`, 'podman rm -f -t 2 c1', 'podman rm -f -t 2 c2', `podman images -q --filter ${mine}`, 'podman rmi i1'])
    expect(r.out).toContain(`${data}/boxes`); expect(readFileSync(join(left, 'work.txt'), 'utf8')).toBe('x'); expect(existsSync(join(home, '.local/bin/jibjarb'))).toBe(false)
    rmSync(join(data, 'boxes'), { recursive: true }); drop('podman'); expect(sh('uninstall.sh', ['--purge']).code).toBe(0); expect(existsSync(data)).toBe(false); expect(readdirSync(home)).toContain('.local')
  })
})
