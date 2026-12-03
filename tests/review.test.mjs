import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { review, verifyReview, readReview } from '../src/review.mjs'
import { runProjectQa, runCommand } from '../src/doctor.mjs'

const cleanPage = '<!doctype html><html lang="en"><head><title>Review fixture</title></head><body><main><h1>Preferences</h1><p>Choose your settings.</p><button id="open" onclick="document.getElementById(\'details\').hidden=false">Open details</button><section id="details" hidden><h2>Details</h2><p>Settings are visible.</p></section></main></body></html>'
const badPage = '<!doctype html><html lang="en"><head><title>Review fixture</title></head><body><main><h1>Preferences</h1><button id="unnamed"></button><div style="width:1800px">Wide content</div><img src="/missing.png"><script>throw new Error("fixture-render-failure")</script></main></body></html>'

test('real desktop/mobile review finds defects, saves evidence, then verifies the repaired same scope', { timeout: 90_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ceramic-review-test-'))
  let fixed = false
  const server = createServer((req, res) => {
    if (req.url === '/missing.png') { res.writeHead(404); res.end(); return }
    res.setHeader('Content-Type', 'text/html'); res.end(fixed ? cleanPage : badPage)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const input = { url: `http://127.0.0.1:${server.address().port}`, readySelector: 'h1' }
    const before = await review(input, { projectRoot: root })
    assert.equal(before.execution, 'completed', JSON.stringify(before.coverage))
    assert.equal(before.verdict, 'FAIL')
    assert.equal(before.doctor.ok, true)
    assert.match(before.doctor.scope, /installed/)
    for (const rule of ['button-name', 'image-alt', 'document-overflow', 'broken-image', 'runtime-error']) assert.ok(before.findings.some(f => f.rule === rule), rule)
    assert.equal(before.coverage.filter(c => c.scenario === 'initial' && c.status === 'completed').length, 2)
    assert.equal((await readFile(join(before.artifacts.directory, 'initial-mobile.png'))).subarray(0, 4).toString('hex'), '89504e47')
    const persisted = await readReview(before.id, root)
    assert.equal(persisted.finishedAt, before.finishedAt)
    fixed = true
    const after = await verifyReview(before.id, { projectRoot: root })
    assert.equal(after.execution, 'completed')
    assert.equal(after.findings.length, 0, JSON.stringify(after.findings))
    assert.equal(after.verification.fixed.length, before.findings.length)
    assert.equal(after.verification.allClear, true)
    assert.equal((await readReview(before.id, root)).verdict, 'FAIL', 'baseline must remain immutable')
    assert.equal(after.score.value, 100)
    assert.equal(after.verdict, 'PASS WITH RISKS', 'skipped visual and project tests must remain disclosed')

    const blocked = await review({ ...input, readySelector: '#does-not-exist', timeoutMs: 1000 }, { projectRoot: root })
    assert.equal(blocked.execution, 'partial')
    assert.equal(blocked.verdict, 'BLOCKED')
    assert.equal(blocked.score.value, null)

    const interactive = await review({ ...input, visual: 'codex', scenarios: [{ id: 'details', actions: [{ kind: 'click', selector: '#open' }, { kind: 'expectText', selector: '#details', value: 'Settings are visible.' }] }] },
      { projectRoot: root, visualJudge: async screens => { assert.equal(screens.length, 2); return { status: 'completed', provider: 'test-double', summary: 'Test adapter only', findings: [] } } })
    assert.ok(interactive.coverage.filter(c => c.scenario === 'details').every(c => c.actionsCompleted === 2))
    assert.equal(interactive.visual.status, 'completed')
    await assert.rejects(readReview('../../etc/passwd', root))
  } finally { await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true }) }
})

test('existing QA runner is reused with structured output; absence and timeouts cannot pass', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ceramic-project-qa-'))
  try {
    assert.equal((await runProjectQa(root, 'browser')).status, 'blocked')
    const directory = join(root, '.agents/skills/design-system-ux-qa/scripts')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'run-qa.mjs'), 'console.log(JSON.stringify({args:process.argv.slice(2)}));process.exit(1)')
    const result = await runProjectQa(root, 'browser')
    assert.equal(result.status, 'failed')
    assert.deepEqual(JSON.parse(result.stdout).args, ['browser', '--json'])
    const timedOut = await runCommand(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd: root, timeoutMs: 50 })
    assert.equal(timedOut.status, 'blocked')
    assert.equal(timedOut.timedOut, true)
    const controller = new AbortController()
    controller.abort()
    assert.equal((await runCommand(process.execPath, ['-e', 'process.exit(0)'], { cwd: root, signal: controller.signal })).status, 'blocked')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('browser findings distinguish unmet UI assertions and clipped controls from blocked checks', { timeout: 90_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ceramic-interaction-test-'))
  let state = 'broken'
  const server = createServer((request, res) => {
    if (request.url === '/analytics') { request.socket.destroy(); return }
    res.setHeader('Content-Type', 'text/html')
    res.end(`<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Preferences</title>
      <style>
        button { min-height: 44px; }
        @media (max-width: 500px) {
          #footer { width: 120px; overflow: hidden; }
          #save { width: 100px; margin-left: ${state === 'broken' ? 110 : 0}px; }
        }
        #actions { width: 120px; overflow-x: auto; }
        #next { width: 80px; margin-left: 105px; }
      </style></head><body><main><h1>Preferences</h1>
      <button id="open">Open details</button>
      <section id="details" hidden><h2>Details</h2><button id="setting">Notification settings</button></section>
      <div id="footer"><button id="save">Save</button></div>
      <div id="actions" tabindex="0" aria-label="More actions"><button id="next">Next</button></div>
      </main><script>
        const trigger = document.querySelector('#open');
        const details = document.querySelector('#details');
        trigger.addEventListener('click', () => {
          if (${state === 'broken'}) fetch('/analytics').catch(() => {});
          if (${state === 'broken' || state === 'reblocked'}) return;
          details.hidden = false;
          document.querySelector('#setting').focus();
        });
        document.addEventListener('keydown', event => {
          if (event.key === 'Escape' && ${state === 'fixed'}) {
            details.hidden = true;
            trigger.focus();
          }
        });
      </script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  const open = { kind: 'click', selector: '#open' }
  const visible = { kind: 'expectVisible', selector: '#details' }
  const scenarios = [
    { id: 'click-details', actions: [open, { kind: 'expectText', selector: '#details', value: 'Notification settings' }] },
    { id: 'keyboard-details', actions: [
      { kind: 'press', value: 'Tab' },
      { kind: 'press', value: 'Enter' },
      visible,
      { kind: 'press', value: 'Escape' },
      { kind: 'expectHidden', selector: '#details' },
      { kind: 'expectFocused', selector: '#open' },
    ] },
  ]
  try {
    const input = { url, readySelector: 'h1', timeoutMs: 1000, scenarios }
    const before = await review(input, { projectRoot: root })
    assert.equal(before.execution, 'completed', JSON.stringify(before.coverage))
    assert.equal(before.verdict, 'FAIL')
    const assertions = before.findings.filter(f => f.rule === 'scenario-assertion')
    assert.deepEqual(assertions.map(f => f.step).sort(), [2, 3])
    for (const failure of assertions) {
      assert.deepEqual(failure.evidence.map(e => e.viewport), ['desktop', 'mobile'])
      for (const evidence of failure.evidence) {
        assert.equal((await readFile(join(before.artifacts.directory, evidence.screenshot))).subarray(0, 4).toString('hex'), '89504e47')
        const browserEvidence = JSON.parse(await readFile(join(before.artifacts.directory, `${failure.scenario}-${evidence.viewport}.json`), 'utf8'))
        assert.ok(browserEvidence.failedRequests.some(request => request.url.endsWith('/analytics') && request.method === 'GET'))
      }
    }
    assert.ok(before.coverage.filter(c => c.scenario === 'keyboard-details').every(c => c.failedAssertion.skippedActions === 3))
    const clipped = before.findings.filter(f => f.rule === 'clipped-control')
    assert.equal(clipped.length, 2, JSON.stringify(clipped))
    assert.ok(clipped.every(f => f.selector === '#save' && f.evidence.length === 1 && f.evidence[0].viewport === 'mobile'))
    assert.deepEqual(clipped[0].evidence[0].visibleSize, [10, clipped[0].evidence[0].size[1]])
    assert.ok(!before.findings.some(f => f.rule === 'document-overflow'))

    state = 'partially-fixed'
    const partial = await verifyReview(before.id, { projectRoot: root })
    const dismissal = partial.findings.find(f => f.rule === 'scenario-assertion')
    assert.equal(dismissal.step, 5)
    assert.ok(partial.verification.new.includes(dismissal.id))
    assert.ok(assertions.every(f => partial.verification.fixed.includes(f.id)))
    const keyboardClip = clipped.find(f => f.scenario === 'keyboard-details')
    assert.ok(partial.verification.unverified.includes(keyboardClip.id))

    state = 'reblocked'
    const skipped = await verifyReview(partial.id, { projectRoot: root })
    assert.ok(skipped.verification.unverified.includes(dismissal.id))

    state = 'fixed'
    const after = await verifyReview(before.id, { projectRoot: root })
    assert.equal(after.findings.length, 0, JSON.stringify(after.findings))
    assert.equal(after.verification.fixed.length, before.findings.length)
    assert.ok(after.coverage.filter(c => c.scenario === 'keyboard-details').every(c => c.actionsCompleted === 6))

    const blocked = await review({ ...input, scenarios: [
      { id: 'invalid-selector', actions: [open, { kind: 'expectText', selector: '[', value: 'Details' }] },
      { id: 'missing-trigger', actions: [{ kind: 'click', selector: '#missing' }, visible] },
    ] }, { projectRoot: root })
    assert.equal(blocked.verdict, 'BLOCKED', JSON.stringify(blocked.coverage))
    assert.ok(!blocked.findings.some(f => f.rule === 'scenario-assertion'))
  } finally {
    await new Promise(resolve => server.close(resolve))
    await rm(root, { recursive: true, force: true })
  }
})
