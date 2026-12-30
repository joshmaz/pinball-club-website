// Optional QA with Playwright. All responses are local, including the simulated outage.
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
try {
  for (const dataset of ['games', 'events']) {
    const page = await browser.newPage({ viewport: {width: 390, height: 844} });
    page.setDefaultTimeout(6000);
    const paths = [];
    let recovered = false;
    let unblock;
    const holdRetry = new Promise(resolve => { unblock = resolve; });
    const id = '6c76d069-3d02-443f-8c33-3f0da3946609';
    const payload = dataset === 'games'
      ? JSON.parse(await readFile(new URL('./fixtures/games.json', import.meta.url)))
      : { _meta: {schemaVersion:1, dataset, source:dataset, generatedAt:new Date().toISOString(), recordCount:1},
          events: [{id, title:'Fixture league', date:'2030-01-01'}] };
    await page.route('**/*', async route => {
      const {hostname, pathname} = new URL(route.request().url());
      if (hostname !== 'fixture.test') return route.abort();
      paths.push(pathname);
      if (pathname === '/snapshots/read-source.json') return route.fulfill({
        json: { schemaVersion:1, mode:'json-first', revision:id }
      });
      if (pathname === '/snapshots/' + dataset + '.json') {
        if (paths.filter(p => p === pathname).length === 2) await holdRetry;
        return route.fulfill(recovered ? {json:payload} : {status:503, body:'private diagnostic'});
      }
      if (pathname === '/' + dataset + '.html' ||
          ['/assets/js/public-data.js', '/assets/js/game-image-delivery.js', '/assets/js/event-links.js', '/assets/js/' + dataset + '.js'].includes(pathname)) {
        return route.fulfill({ path:fileURLToPath(new URL('..' + pathname, import.meta.url)) });
      }
      return route.abort();
    });
    await page.goto('https://fixture.test/' + dataset + '.html');
    const retry = page.getByRole('button', {name:'Retry', exact:true});
    await retry.waitFor();
    assert.match(await page.getByRole('status').filter({hasText:'Please try again'}).innerText(), /couldn’t load/);
    assert.doesNotMatch(await page.locator('body').innerText(), /private diagnostic|Details:/);
    await retry.focus();
    await page.keyboard.press('Enter');
    assert.equal(await retry.isDisabled(), true);
    assert.match(await page.locator('[role=status]').filter({hasText:'Loading the'}).innerText(), /Loading the/);
    await retry.evaluate(button => button.click());
    unblock();
    await page.waitForFunction(() => document.activeElement?.matches('button[data-retry]:enabled'));
    recovered = true;
    await retry.click();
    await page.getByText(dataset === 'games' ? 'Future Spa' : 'Fixture league', {exact:false}).first().waitFor();
    assert.equal(await retry.count(), 0);
    assert.equal(paths.filter(path => path === '/snapshots/' + dataset + '.json').length, 3);
    assert.ok(!paths.includes('/data/' + dataset + '.json'));
    console.log(dataset, 'keyboard retry, repeat failure and recovery passed');
    await page.close();
  }
} finally {
  await browser.close();
}
