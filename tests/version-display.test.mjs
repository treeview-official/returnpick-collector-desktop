import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const script = fs.readFileSync(new URL('../src/ui/app.js', import.meta.url), 'utf8');
// Run the actual renderer offline. The IPC state promise intentionally never resolves: each test supplies its own version.
function versionUi() {
  const nodes = new Map();
  const document = { title: '', querySelectorAll: () => [], getElementById(id) {
    if (!nodes.has(id)) nodes.set(id, { textContent: '', addEventListener() {} });
    return nodes.get(id);
  }};
  const render = vm.runInNewContext(script + '\n;renderVersion;', { document, window: { collector: { state: () => new Promise(() => {}), onChange() {} } }, setInterval() {} });
  return { render, document, badge: document.getElementById('app-version'), footer: document.getElementById('footer-version') };
}
test('header, title and footer follow the supplied runtime version, including prereleases, without a download or settings change', () => {
  const { render, document, badge, footer } = versionUi();
  for (const v of ['1.4.3', '8.7.6-rc.12', '2.0.0+build.3']) {
    render(v);
    assert.equal(badge.textContent, '실행 버전 ' + v);
    assert.equal(document.title, 'ReturnPick Collector v' + v);
    assert.equal(footer.textContent, document.title);
  }
});
test('missing version never substitutes the last version or an assumed current release', () => {
  const { render, document, badge, footer } = versionUi();
  for (const missing of [undefined, null, '', '  ']) {
    render('9.9.9'); render(missing);
    assert.equal(badge.textContent, '버전 확인 불가');
    assert.equal(document.title, 'ReturnPick Collector');
    assert.equal(footer.textContent, document.title);
  }
});
