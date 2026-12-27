import { chromium, errors } from 'playwright'
import AxeBuilder from '@axe-core/playwright'
import { finding, scenarioAssertions } from './contracts.mjs'

// Adapted from Ceramic's tools/ai-user-testing/runner.ts observe() and browser QA:
// use rendered geometry, fresh sessions, real focus movement and recorded evidence.
export async function observePage(page) {
  return page.evaluate(() => {
    const shown = element => {
      const rect = element.getBoundingClientRect(), css = getComputedStyle(element)
      return rect.width > 0 && rect.height > 0 && css.visibility !== 'hidden' && css.display !== 'none'
    }
    const selectorFor = element => {
      const segments = []
      for (let node = element; node; node = node.parentElement) {
        if (node.id && document.getElementById(node.id) === node) {
          segments.unshift(`#${CSS.escape(node.id)}`)
          break
        }
        if (!node.parentElement) {
          segments.unshift(node.localName)
          break
        }
        const index = Array.prototype.indexOf.call(node.parentElement.children, node)
        segments.unshift(`${node.localName}:nth-child(${index + 1})`)
      }
      return segments.join(' > ')
    }
    const viewportWidth = document.documentElement.clientWidth
    const viewportHeight = document.documentElement.clientHeight
    const clippedControls = []
    const controlSelector = 'button, input, select, textarea, a[href], [role="button"], [role="link"], [tabindex="0"]'
    for (const control of document.querySelectorAll(controlSelector)) {
      if (!control.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || control.closest('[aria-hidden="true"], [inert]') || control.matches(':disabled, [aria-disabled="true"]')) continue
      const rect = control.getBoundingClientRect()
      if (!rect.width || !rect.height || rect.right <= 0 || rect.left >= viewportWidth || rect.bottom <= 0 || rect.top >= viewportHeight) continue

      let left = rect.left, right = rect.right, top = rect.top, bottom = rect.bottom
      let clippingAncestor, scrollable = false
      let positioned = ['absolute', 'fixed'].includes(getComputedStyle(control).position) ? control : null
      for (let ancestor = control.parentElement; ancestor && ancestor !== document.body && ancestor !== document.documentElement; ancestor = ancestor.parentElement) {
        const css = getComputedStyle(ancestor)
        // An out-of-flow descendant escapes overflow when its containing block lies outside the clip.
        if (positioned && !ancestor.contains(positioned.offsetParent)) continue
        if (['absolute', 'fixed'].includes(css.position)) positioned = ancestor
        if (css.overflowX === 'visible' && css.overflowY === 'visible') continue
        if (css.transform !== 'none' || css.rotate !== 'none' || css.scale !== 'none' || !ancestor.offsetWidth || !ancestor.offsetHeight) continue

        const box = ancestor.getBoundingClientRect()
        const scaleX = box.width / ancestor.offsetWidth
        const scaleY = box.height / ancestor.offsetHeight
        const clipLeft = box.left + ancestor.clientLeft * scaleX, clipRight = clipLeft + ancestor.clientWidth * scaleX
        const clipTop = box.top + ancestor.clientTop * scaleY, clipBottom = clipTop + ancestor.clientHeight * scaleY
        const cropsX = rect.left < clipLeft - 2 || rect.right > clipRight + 2
        const cropsY = rect.top < clipTop - 2 || rect.bottom > clipBottom + 2
        if ((cropsX && ['auto', 'scroll'].includes(css.overflowX)) || (cropsY && ['auto', 'scroll'].includes(css.overflowY))) {
          scrollable = true
          break
        }
        if (cropsX && ['hidden', 'clip'].includes(css.overflowX)) {
          left = Math.max(left, clipLeft)
          right = Math.min(right, clipRight)
          clippingAncestor ??= ancestor
        }
        if (cropsY && ['hidden', 'clip'].includes(css.overflowY)) {
          top = Math.max(top, clipTop)
          bottom = Math.min(bottom, clipBottom)
          clippingAncestor ??= ancestor
        }
      }
      if (scrollable || !clippingAncestor) continue
      const width = Math.max(0, right - left), height = Math.max(0, bottom - top)
      if (rect.width - width < Math.max(4, rect.width * 0.15) && rect.height - height < Math.max(4, rect.height * 0.15)) continue
      clippedControls.push({
        selector: selectorFor(control), ancestor: selectorFor(clippingAncestor),
        size: [Math.round(rect.width), Math.round(rect.height)], visibleSize: [Math.round(width), Math.round(height)],
      })
      if (clippedControls.length === 50) break
    }
    return {
      title: document.title,
      language: document.documentElement.lang,
      direction: getComputedStyle(document.documentElement).direction,
      theme: document.documentElement.dataset.theme || document.body.dataset.theme || null,
      colorMode: document.documentElement.dataset.colorMode || document.body.dataset.colorMode || null,
      unnamedInputs: [...document.querySelectorAll('input,select,textarea')].filter(element => shown(element) && !['hidden','submit','reset','button','image'].includes(element.type) && !element.getAttribute('aria-label')?.trim() && !element.getAttribute('title')?.trim() && ![...(element.labels ?? [])].some(label => label.textContent?.trim()) && !(element.getAttribute('aria-labelledby')?.trim().split(/\s+/).every(id => document.getElementById(id)?.textContent?.trim()))).slice(0,50).map(element => element.id ? `#${CSS.escape(element.id)}` : element.tagName.toLowerCase()),
      activeMotion: document.getAnimations().filter(animation => { const target = animation.effect?.target, timing = animation.effect?.getComputedTiming(); return target instanceof Element && shown(target) && animation.playState === 'running' && (Number(timing?.activeDuration) > 10 || timing?.activeDuration === Infinity) }).slice(0,100).map(animation => ({ duration: String(animation.effect.getComputedTiming().activeDuration) })),
      reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
      text: document.body.innerText.slice(0, 12000),
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth,
      clippedControls,
      brokenImages: [...document.images].filter(img => shown(img) && img.complete && img.naturalWidth === 0).map(img => img.id ? `#${CSS.escape(img.id)}` : `img[src="${CSS.escape(img.getAttribute('src') || '')}"]`).slice(0, 20),
      controls: [...document.querySelectorAll('button,select,input,a[href],[tabindex="0"]')].filter(shown).slice(0, 60).map(element => ({
        tag: element.tagName, label: element.getAttribute('aria-label') || element.textContent?.trim().slice(0, 160) || '',
        disabled: element.matches(':disabled'), tabIndex: element.tabIndex,
      })),
    }
  })
}

async function perform(page, action) {
  const target = action.selector ? page.locator(action.selector) : null
  switch (action.kind) {
    case 'click': return target.click()
    case 'press': return page.keyboard.press(action.value === 'Space' ? ' ' : action.value)
    case 'fill': return target.fill(action.value)
    case 'select': return target.selectOption(action.value)
    case 'expectVisible': return target.waitFor({ state: 'visible' })
    case 'expectHidden': return target.waitFor({ state: 'hidden' })
    case 'expectFocused': return target.and(page.locator(':focus')).waitFor({ state: 'visible' })
    case 'expectText': {
      await page.waitForFunction(({ selector, value }) => {
        const element = document.querySelector(selector)
        if (!element?.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false
        const { width, height } = element.getBoundingClientRect()
        return width > 0 && height > 0 && (element.innerText ?? element.textContent)?.includes(value)
      }, action)
      return
    }
  }
}

export async function launchBrowser() {
  return chromium.launch({ headless: true })
}

export async function inspectScenario(browser, input, scenario, viewport, directory, contextPolicy) {
  const { id: viewportId, width, height, ...device } = viewport
  const context = await browser.newContext({ ...device, viewport: { width: viewport.width, height: viewport.height },
    locale: scenario.locale ?? 'en-US', reducedMotion: scenario.reducedMotion ?? 'reduce', serviceWorkers: 'block' })
  const page = await context.newPage()
  page.setDefaultTimeout(input.timeoutMs)
  const runtimeErrors = [], failedRequests = []
  page.on('pageerror', error => { if (runtimeErrors.length < 20) runtimeErrors.push(error.message.slice(0, 1000)) })
  let scenarioOrigin, blockedWrite = false
  page.on('requestfailed', request => {
    const url = new URL(request.url())
    const method = request.method()
    const reason = request.failure()?.errorText
    const resourceType = request.resourceType()
    // A hosted policy can prevent exercising a same-origin write. Other failed
    // requests remain evidence because their relationship to the assertion is unknown.
    if (contextPolicy && url.origin === scenarioOrigin && !['GET', 'HEAD'].includes(method)
      && reason?.startsWith('net::ERR_BLOCKED_BY_CLIENT') && ['fetch', 'xhr', 'document'].includes(resourceType)) blockedWrite = true
    if (failedRequests.length < 30) {
      failedRequests.push({ url: url.origin + url.pathname, reason, method, resourceType })
    }
  })
  const coverage = { scenario: scenario.id, viewport: viewportId, width: viewport.width, height: viewport.height, status: 'blocked', checks: [], actionsCompleted: 0 }
  const evidence = { viewport: viewportId, scenario: scenario.id, screenshot: `${scenario.id}-${viewportId}.png` }
  const findings = []
  try {
    if (contextPolicy) await contextPolicy(context, page)
    const response = await page.goto(scenario.url ?? input.url, { waitUntil: 'domcontentloaded', timeout: input.timeoutMs })
    await page.locator(scenario.readySelector ?? input.readySelector ?? 'body').waitFor({ state: 'visible' })
    await page.evaluate(() => Promise.race([document.fonts.ready, new Promise(resolve => setTimeout(resolve, 3000))]))
    if (scenario.direction) await page.evaluate(direction => { document.documentElement.dir = direction }, scenario.direction)
    const assertOrigin = () => {
      if (input.expectedOrigin && new URL(page.url()).origin !== input.expectedOrigin) throw new Error('Preview redirected away from the authorized origin.')
    }
    assertOrigin()
    if (input.expectedCommit) {
      const marker = response?.headers()['x-ceramic-commit'] ?? await page.evaluate(() => document.querySelector('meta[name="ceramic-commit"]')?.getAttribute('content'))
      if (marker !== input.expectedCommit) throw new Error('Rendered preview does not attest the exact reviewed commit.')
    }
    scenarioOrigin = new URL(page.url()).origin
    for (const [index, action] of scenario.actions.entries()) {
      const step = index + 1
      const assertion = scenarioAssertions.includes(action.kind)
      try {
        await perform(page, action)
        coverage.actionsCompleted++
        if (assertion) coverage.checks.push(`scenario-assertion:${step}`)
      } catch (error) {
        if (!assertion || !(error instanceof errors.TimeoutError)) throw error
        assertOrigin()
        if (blockedWrite) throw new Error(`Step ${step} could not be verified after the browser policy blocked a same-origin write during the scenario.`, { cause: error })
        const expected = {
          expectVisible: 'become visible',
          expectHidden: 'become hidden',
          expectFocused: 'receive keyboard focus',
          expectText: `show ${JSON.stringify(action.value)}`,
        }[action.kind]
        const result = { step, kind: action.kind, selector: action.selector, expected, actual: 'timed-out' }
        coverage.failedAssertion = { ...result, skippedActions: scenario.actions.length - step }
        findings.push(finding({
          rule: 'scenario-assertion', category: 'interaction', severity: 'serious', title: 'Expected UI state was not reached',
          selector: action.selector, scenario: scenario.id, step,
          evidence: { ...evidence, ...result, detail: `Step ${step}: expected ${action.selector} to ${expected} within ${input.timeoutMs}ms.` },
          fix: 'Restore the expected UI state and rerun this scenario on both viewports.',
        }))
        break
      }
    }
    assertOrigin()
    // Assertion steps/readiness are the readiness contract; no fixed sleep or network-idle assumption.
    const observation = await observePage(page)
    coverage.actual = { url: page.url(), language: observation.language, direction: observation.direction, theme: observation.theme, colorMode: observation.colorMode, reducedMotion: observation.reducedMotion }
    coverage.directionForced = Boolean(scenario.direction)
    await page.screenshot({ path: `${directory}/${evidence.screenshot}`, animations: 'disabled', timeout: input.timeoutMs })
    const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
    coverage.checks.push(...new Set([...axe.passes, ...axe.violations, ...axe.inapplicable].map(rule => rule.id).filter(id => !axe.incomplete.some(rule => rule.id === id))))
    coverage.incomplete = axe.incomplete.map(rule => ({ rule: rule.id, nodes: rule.nodes.length }))
    for (const violation of axe.violations) {
      for (const node of violation.nodes.slice(0, 50)) {
        findings.push(finding({ rule: violation.id, category: 'accessibility', severity: violation.impact ?? 'moderate', title: violation.help,
          scenario: scenario.id, selector: node.target.join(' '),
          evidence: { ...evidence, engine: 'axe-core', helpUrl: violation.helpUrl, detail: node.failureSummary?.slice(0, 2000) },
          fix: `Fix ${violation.id} in the owning component or semantic token. ${violation.description} See ${violation.helpUrl}` }))
      }
    }
    // Measure motion before the screenshot disables animations. Computed styles
    // include cross-file CSS and JS-created animations under the requested media.
    coverage.checks.push('reduced-motion', 'input-label')
    for (const selector of observation.unnamedInputs ?? []) findings.push(finding({ rule: 'input-label', category: 'accessibility', severity: 'serious', title: 'Rendered form control has no programmatic label', selector, scenario: scenario.id,
      evidence, fix: 'Associate visible label text with the control or supply a meaningful accessible name. Placeholder text alone is not a label.' }))

    if (observation.reducedMotion && observation.activeMotion?.length) findings.push(finding({ rule: 'reduced-motion', category: 'motion', severity: 'serious', title: 'Animation remains active with reduced motion requested', scenario: scenario.id,
      evidence: { ...evidence, detail: `${observation.activeMotion.length} visible animations exceed 10ms under prefers-reduced-motion: reduce.` }, fix: 'Disable nonessential motion for reduced-motion users in the owning component or stylesheet; validate essential motion manually.' }))
    coverage.checks.push('document-overflow', 'clipped-control', 'broken-image', 'runtime-error', 'http-status')
    if (observation.documentWidth > observation.viewportWidth + 1) findings.push(finding({ rule: 'document-overflow', category: 'responsive', severity: 'serious', title: 'Document overflows horizontally', selector: 'html', scenario: scenario.id,
      evidence: { ...evidence, detail: `${observation.documentWidth}px content in ${observation.viewportWidth}px viewport.` }, fix: 'Fix the owning layout contract. Contain wide tables/media in their intended scroll surface; preserve access to all content.' }))
    for (const control of observation.clippedControls) findings.push(finding({
      rule: 'clipped-control', category: 'responsive', severity: 'serious', title: 'Interactive control is clipped by its container',
      selector: control.selector, scenario: scenario.id,
      evidence: { ...evidence, detail: `${control.visibleSize.join(' × ')}px visible out of ${control.size.join(' × ')}px inside ${control.ancestor}.`, ...control },
      fix: 'Give the control enough space in its owning layout or make the intended container scrollable.',
    }))
    for (const selector of observation.brokenImages) findings.push(finding({ rule: 'broken-image', category: 'content', severity: 'moderate', title: 'Visible image failed to load', selector, scenario: scenario.id,
      evidence, fix: 'Repair the image source or its delivery configuration; preserve its accessible text alternative.' }))
    if (runtimeErrors.length) findings.push(finding({ rule: 'runtime-error', category: 'runtime', severity: 'serious', title: 'Uncaught browser error', scenario: scenario.id,
      evidence: { ...evidence, detail: runtimeErrors.join('\n') }, fix: 'Resolve the uncaught error in the component or data binding; re-run the same scenario.' }))
    if (response && response.status() >= 400) findings.push(finding({ rule: 'http-status', category: 'runtime', severity: 'serious', title: `Page returned HTTP ${response.status()}`, scenario: scenario.id,
      evidence, fix: 'Repair the route or server response and verify the intended page loads.' }))
    const keyboard = []
    // Tab samples are observations, not proof of complete keyboard/focus accessibility.
    for (let index = 0; index < 8; index++) {
      await page.keyboard.press('Tab')
      keyboard.push(await page.evaluate(() => {
        const element = document.activeElement, rect = element?.getBoundingClientRect()
        return { tag: element?.tagName, label: (element?.getAttribute('aria-label') || element?.textContent || '').trim().slice(0, 100),
          inViewport: Boolean(rect && rect.width && rect.height && rect.top >= 0 && rect.bottom <= innerHeight) }
      }))
    }
    coverage.status = 'completed'
    return { coverage, findings, observation, keyboard, failedRequests, screenshot: evidence.screenshot }
  } catch (error) {
    coverage.message = String(error.message).slice(0, 1500)
    await page.screenshot({ path: `${directory}/${evidence.screenshot}`, animations: 'disabled', timeout: 3000 }).catch(() => {})
    return { coverage, findings, failedRequests, screenshot: evidence.screenshot }
  } finally { await context.close() }
}
