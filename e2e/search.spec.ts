// The main flow: type a query, get result cards, open one, look at its tabs, and go as far as the install
// confirmation without installing. Written against roles and names (the search box, the tabs, the skill's own
// name), so more buttons, columns or chips on these screens do not break it.
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { findSkill, SEARCH } from './support/fixture.ts';

const { plugin, skill } = findSkill(SEARCH.skill);

test.describe('검색 흐름', () => {
  test('검색창에 이름 앞부분을 치면 제안 목록이 뜬다', async ({ page }) => {
    await page.goto('/');
    const box = page.getByRole('combobox', { name: '검색어' });
    // key by key, as a person types: the list is asked for after a short pause in typing
    await box.pressSequentially(SEARCH.prefix, { delay: 50 });
    const list = page.getByRole('listbox');
    await expect(list).toBeVisible();
    await expect(box).toHaveAttribute('aria-expanded', 'true');
    await expect(list.getByRole('option').filter({ hasText: SEARCH.skill }).first()).toBeVisible();
    // Esc closes the list and leaves what was typed
    await box.press('Escape');
    await expect(list).toBeHidden();
    await expect(box).toHaveValue(SEARCH.prefix);
  });

  test('제안에 마우스가 올라가 있어도 Enter는 입력한 검색어를 찾는다', async ({ page }) => {
    await page.goto('/');
    const box = page.getByRole('combobox', { name: '검색어' });
    await box.pressSequentially(SEARCH.prefix, { delay: 50 });
    const list = page.getByRole('listbox');
    const option = list.getByRole('option').first();
    await expect(option).toBeVisible();
    // the pointer over a row (the list opens where a resting pointer often is): a highlight by CSS only, never the
    // row Enter picks, which the arrow keys alone choose. The event is dispatched, not moved to: the search box's
    // clip-path cuts the list off from a real pointer
    await option.dispatchEvent('mouseover');
    await expect(box).not.toHaveAttribute('aria-activedescendant');
    await expect(list.locator('[aria-selected="true"]')).toHaveCount(0);
    await box.press('Enter');
    // what was typed is searched (a one-word search runs on for a few seconds: only the box and the address are read)
    await expect(box).toHaveValue(SEARCH.prefix);
    await expect(page).toHaveURL((url) => url.pathname === '/' && url.search === `?q=${SEARCH.prefix}`);
    await expect(list).toBeHidden();
  });

  test('제안을 누르면 그 제안을 고른다', async ({ page }) => {
    await page.goto('/');
    const box = page.getByRole('combobox', { name: '검색어' });
    // a fixture owner: its name leads the list, and picking it opens its skills from the local index
    await box.pressSequentially('sf-e2e-popular', { delay: 50 });
    const list = page.getByRole('listbox');
    const option = list.getByRole('option').first();
    await expect(option).toBeVisible();
    const text = (await option.locator('.suggest-text').textContent()) ?? '';
    // dispatched for the same reason as above
    await option.dispatchEvent('click');
    await expect(box).toHaveValue(text);
    await expect(list).toBeHidden();
    await expect(page.locator('.results a.card-link').first()).toBeVisible();
  });

  test('제안을 고른 뒤 ↓는 그 제안 목록을 다시 열지 않고 첫 결과 카드로 간다', async ({ page }) => {
    await page.goto('/');
    const box = page.getByRole('combobox', { name: '검색어' });
    // a fixture owner: its name leads the list, and picking it opens its skills from the local index
    await box.pressSequentially('sf-e2e-popular', { delay: 50 });
    const list = page.getByRole('listbox');
    await expect(list).toBeVisible();
    // a list closed with Esc comes back on ↓
    await box.press('Escape');
    await expect(list).toBeHidden();
    await box.press('ArrowDown');
    await expect(box).toHaveAttribute('aria-expanded', 'true');
    await box.press('Enter');
    const first = page.locator('.results a.card-link').first();
    await expect(first).toBeVisible();
    await box.press('ArrowDown');
    await expect(first).toBeFocused();
    await expect(box).toHaveAttribute('aria-expanded', 'false');
  });

  test('검색한 뒤 ↓는 지난 제안 목록이 아니라 첫 결과 카드로 간다', async ({ page }) => {
    await page.goto('/');
    const box = page.getByRole('combobox', { name: '검색어' });
    await box.pressSequentially(SEARCH.skill, { delay: 50 });
    await expect(page.getByRole('listbox')).toBeVisible();
    // Enter with no suggestion highlighted searches what is typed
    await box.press('Enter');
    const first = page.locator('.results a.card-link').first();
    // one word is also looked up as a repository name: offline that waits a few seconds; the list is final once
    // "중지" is gone (a provisional first card can still be replaced before that)
    await expect(first).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('button', { name: '중지', exact: true })).toHaveCount(0, { timeout: 30_000 });
    await box.press('ArrowDown');
    await expect(first).toBeFocused();
    await expect(box).toHaveAttribute('aria-expanded', 'false');
  });

  test('검색 → 결과 카드 → 스킬 상세의 탭 → 설치 확인 창에서 취소', async ({ page, problems }) => {
    // Offline, the server cannot read the files an install would bring: that one request answers 502 and the install
    // tab says so (the install then needs a deliberate tick). The browser logs the 502 as a console error.
    problems.allow(/\/install-scan/);
    const installRequests: string[] = [];
    page.on('request', (req) => {
      if (req.method() !== 'GET' && /\/api\/(install|uninstall)$/.test(new URL(req.url()).pathname)) installRequests.push(req.url());
    });

    await page.goto('/');
    const box = page.getByRole('combobox', { name: '검색어' });
    await box.fill(SEARCH.query);
    await box.press('Enter');

    // a result card is an article whose title links to the skill
    const card = page.getByRole('article').filter({ has: page.getByRole('link', { name: skill.name, exact: true }) });
    await expect(card).toBeVisible();
    await expect(card).toContainText(skill.description);
    await card.getByRole('link', { name: skill.name, exact: true }).click();

    // the skill's own screen
    await expect(page).toHaveURL(/\/skill\?id=/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(skill.name);
    const tab = (name: string | RegExp) => page.getByRole('tab', { name, exact: typeof name === 'string' });
    const panel = page.getByRole('tabpanel');
    for (const name of ['개요', '설치', 'SKILL.md', /^파일/]) await expect(tab(name)).toBeVisible();
    await expect(tab('개요')).toHaveAttribute('aria-selected', 'true');
    await expect(panel).toContainText(skill.description);

    await tab('SKILL.md').click();
    await expect(tab('SKILL.md')).toHaveAttribute('aria-selected', 'true');
    await expect(panel).toBeVisible();

    await tab(/^파일/).click();
    await expect(tab(/^파일/)).toHaveAttribute('aria-selected', 'true');
    for (const file of skill.files ?? []) await expect(panel.getByText(file.path, { exact: true })).toBeVisible();

    // the install tab: what would run, and the button that opens the confirmation
    await tab('설치').click();
    await expect(tab('설치')).toHaveAttribute('aria-selected', 'true');
    await expect(panel).toContainText(`${plugin.name}@${plugin.marketplace}`);
    const start = panel.getByRole('button', { name: /설치…$/ });
    await expect(start).toBeEnabled({ timeout: 30_000 }); // once the preview and the file check have answered

    // the confirmation names the skill; it is cancelled, never confirmed
    await start.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('heading')).toContainText(skill.name);
    await dialog.getByRole('button', { name: '취소', exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(installRequests, '설치 요청은 보내지 않습니다').toEqual([]);

    // back in the results: the search screen kept them while the skill was open
    await page.goBack();
    await expect(card).toBeVisible();
    await expect(box).toHaveValue(SEARCH.query);
  });
});

test.describe('검색 결과 화면', () => {
  const stop = (page: Page) => page.getByRole('button', { name: '중지', exact: true });
  /** Searches from the first screen and waits until the search has ended ("중지" gone): the list is the final one. */
  async function search(page: Page, query: string) {
    await page.goto('/');
    const box = page.getByRole('combobox', { name: '검색어' });
    await box.fill(query);
    await box.press('Enter');
    // started (or already answered from the cache), then ended: a one-word query is also looked up as a repository
    // name, which offline waits a few seconds
    await expect(stop(page).or(page.locator('.results a.card-link, .results .empty')).first()).toBeVisible();
    await expect(stop(page)).toHaveCount(0, { timeout: 30_000 });
  }

  test('같은 이름 저장소 카드의 스킬 버튼은 결과 목록에 없는 스킬도 연다', async ({ page }) => {
    // opened first from a result card of another search: its page shows that search's score
    const score = page.getByTitle('검색 결과 기준 점수');
    await search(page, 'creating a new skill');
    await page.locator('.results').getByRole('link', { name: 'skill-creator', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('skill-creator');
    await expect(score).toBeVisible();
    await page.goBack();
    // one word: the anthropics/skills repo card lists its skills, skill-creator among them (typed into the box, not
    // search(): its reload would forget what the first open kept)
    const box = page.getByRole('combobox', { name: '검색어' });
    await box.fill('skills');
    await box.press('Enter');
    const repoCard = page.getByLabel('이름이 같은 GitHub 저장소');
    const button = repoCard.getByRole('button', { name: 'skill-creator', exact: true });
    await expect(button).toBeVisible({ timeout: 30_000 });
    await expect(stop(page)).toHaveCount(0, { timeout: 30_000 });
    // skill-creator pre-approves Bash: this filter, applied to every candidate, leaves it out of the results
    await page.getByRole('complementary', { name: '결과 분류 필터' }).getByRole('checkbox', { name: /Bash 사전 승인 없음/ }).check();
    const answer = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/search' && !!r.request().postDataJSON()?.filters?.facets);
    await page.getByRole('button', { name: '이 조건으로 전체에서 다시 찾기', exact: true }).first().click();
    // not even folded away: the answer's results do not hold it, while the repo card still lists it
    const events = (await (await answer).text())
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; items?: Array<{ name: string }> });
    const results = events.filter((e) => e.type === 'results').at(-1);
    expect(results?.items?.map((it) => it.name)).not.toContain('skill-creator');
    await expect(page.getByRole('button', { name: '전체 후보에서 거른 결과 · 되돌리기', exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(stop(page)).toHaveCount(0, { timeout: 30_000 });
    await expect(button).toBeVisible();
    const view = page.waitForRequest((r) => /^\/api\/skills\/[^/]+$/.test(new URL(r.url()).pathname));
    await button.click();
    await expect(page).toHaveURL(/\/skill\?id=/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('skill-creator');
    // no result of this search stands behind it: not the first open's score, nor its place in that search for the log
    expect(new URL((await view).url()).searchParams.has('pos')).toBe(false);
    await expect(score).toHaveCount(0);
  });

  test('복사한 검색 주소를 새 탭에서 열면 그 쪽이 보인다', async ({ page, context }) => {
    // words of skills in five fixture repos: five cards a page make two pages
    await search(page, 'pdf excel word review react deploy');
    await page.getByRole('combobox', { name: '페이지당 개수' }).selectOption('5');
    const pager = (p: Page) => p.getByRole('navigation', { name: '검색 결과 페이지' });
    await pager(page).getByRole('button', { name: '2', exact: true }).click();
    await expect(page).toHaveURL(/[?&]page=2(&|$)/);
    // a new tab has no stored copy of the results (sessionStorage): it searches again, and stays on page 2
    const tab = await context.newPage();
    await tab.goto(page.url());
    await expect(pager(tab).getByRole('button', { name: '2', exact: true })).toHaveAttribute('aria-current', 'page', { timeout: 30_000 });
    await expect(stop(tab)).toHaveCount(0, { timeout: 30_000 });
    await expect(tab).toHaveURL(/[?&]page=2(&|$)/);
  });

  /**
   * A search ends and gets a sort; the next one is held back until the settings screen shows, and ends there (the
   * search page stays mounted, hidden). Returns the second query.
   */
  async function searchEndsElsewhere(page: Page): Promise<string> {
    await search(page, SEARCH.query);
    await page.getByRole('combobox', { name: '정렬 기준' }).selectOption('name');
    await expect(page).toHaveURL(/[?&]sort=name(&|$)/);
    const later = 'fill pdf forms';
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/search', async (route) => {
      await held;
      await route.fallback();
    });
    const box = page.getByRole('combobox', { name: '검색어' });
    await box.fill(later);
    await box.press('Enter');
    await expect(stop(page)).toBeVisible();
    await page.getByRole('banner').getByRole('link', { name: '설정', exact: true }).click();
    await expect(page).toHaveURL(/\/settings$/);
    release();
    // by CSS: role locators skip what is hidden
    const hidden = page.locator('.search-page');
    await expect(hidden.locator('.results a.card-link')).not.toHaveCount(0, { timeout: 30_000 });
    await expect(hidden.locator('button', { hasText: /^중지$/ })).toHaveCount(0, { timeout: 30_000 });
    await page.unroute('**/api/search');
    return later;
  }
  const shows = (query: string) => (url: URL) => url.pathname === '/' && url.searchParams.get('q') === query && url.searchParams.get('sort') === 'name';

  test('다른 화면에 있는 동안 끝난 검색도 "검색" 메뉴가 그 주소로 연다', async ({ page }) => {
    const later = await searchEndsElsewhere(page);
    await page.getByRole('banner').getByRole('link', { name: '검색', exact: true }).click();
    // not the search before it, and with the sort the screen shows
    await expect(page).toHaveURL(shows(later));
  });

  test('다른 화면에 있는 동안 끝난 검색으로 뒤로 가기로 돌아오면 주소가 화면을 따라간다', async ({ page }) => {
    const later = await searchEndsElsewhere(page);
    // the history entry was written when the search began, before the sort was added to it
    await page.goBack();
    await expect(page.getByRole('combobox', { name: '검색어' })).toBeVisible();
    await expect(page).toHaveURL(shows(later));
  });

  test('끝나지 않은 검색은 새로 고침하면 다시 찾는다', async ({ page }) => {
    // the answer without its "done" line: the stream is cut before the search ended, which leaves the page as a stop
    // does (results on screen, no end)
    await page.route('**/api/search', async (route) => {
      const answer = await route.fetch();
      const lines = (await answer.text()).split('\n').filter((line) => line && (JSON.parse(line) as { type: string }).type !== 'done');
      await route.fulfill({ response: answer, body: `${lines.join('\n')}\n` });
    });
    await page.goto('/');
    const box = page.getByRole('combobox', { name: '검색어' });
    await box.fill('merge or split pdf documents');
    await box.press('Enter');
    const first = page.locator('.results a.card-link').first();
    await expect(first).toBeVisible({ timeout: 30_000 });
    await expect(stop(page)).toHaveCount(0, { timeout: 30_000 });
    // not kept as this tab's last finished search
    expect(await page.evaluate(() => sessionStorage.getItem('skill-finder-last-search'))).toBeNull();
    await page.unroute('**/api/search');
    const again = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/search');
    await page.reload();
    await again;
    await expect(first).toBeVisible({ timeout: 30_000 });
    await expect(stop(page)).toHaveCount(0, { timeout: 30_000 });
  });

  test('쪽의 마지막 카드 아래 "N개 더 보기"는 펼친 카드가 이어지는 다음 쪽을 보인다', async ({ page }) => {
    // deploy-bootstrap is 위험 높음: the limit is picked before searching (search() would reload the page)
    await page.goto('/');
    await page.getByLabel('최대 위험 등급').selectOption('high');
    const box = page.getByRole('combobox', { name: '검색어' });
    await box.fill('pdf excel word review react deploy');
    await box.press('Enter');
    const links = page.locator('.results a.card-link');
    await expect(stop(page).or(links).first()).toBeVisible();
    await expect(stop(page)).toHaveCount(0, { timeout: 30_000 });
    await page.getByRole('combobox', { name: '정렬 기준' }).selectOption('name');
    await page.getByRole('combobox', { name: '페이지당 개수' }).selectOption('5');
    // by name, five a page: anthropics/skills shows docx and pdf, and its xlsx folds under pdf, the page's last card,
    // whose button ends the page
    await expect(links).toHaveCount(5);
    await expect(links.nth(4)).toHaveText('pdf');
    const more = page.locator('.results > :last-child');
    await expect(more).toHaveText('anthropics/skills에서 1개 더 보기');
    await more.click();
    // what it opened starts page 2: that page is shown, with the focus on its first card (D#be06)
    const pager = page.getByRole('navigation', { name: '검색 결과 페이지' });
    await expect(pager.getByRole('button', { name: '2', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('.results').getByRole('link', { name: 'xlsx', exact: true })).toBeFocused();
    await expect(page).toHaveURL(/[?&]page=2(&|$)/);
  });

  test('고른 업데이트 라디오를 다시 누르면 필터와 함께 라디오도 꺼진다', async ({ page }) => {
    await search(page, SEARCH.query);
    // the fixture's commits are 12 days old (e2e/server/seed.ts), so "30일 안" can be picked
    const radio = page.getByRole('complementary', { name: '결과 분류 필터' }).getByRole('radio', { name: /30일 안/ });
    const chip = page.getByRole('button', { name: '필터 업데이트 30일 안 끄기', exact: true });
    await radio.click();
    await expect(radio).toBeChecked();
    await expect(chip).toBeVisible();
    await radio.click();
    await expect(chip).toHaveCount(0);
    await expect(radio).not.toBeChecked();
    // and on again with the next click, as it looks
    await radio.click();
    await expect(radio).toBeChecked();
    await expect(chip).toBeVisible();
  });

  test("'낮음만'으로 찾은 결과의 위험 숨김 칩은 주의까지 센다고 말한다", async ({ page }) => {
    await page.goto('/');
    await page.getByLabel('최대 위험 등급').selectOption('low');
    const box = page.getByRole('combobox', { name: '검색어' });
    await box.fill(SEARCH.query);
    await box.press('Enter');
    await expect(page.getByRole('link', { name: SEARCH.skill, exact: true })).toBeVisible();
    await expect(stop(page)).toHaveCount(0);
    // the server counts everything above 낮음 (the fixture's pdf-ocr is 주의), not only 위험 높음
    await expect(page.getByRole('button', { name: /^위험 낮음만으로 \d+개 숨김 · 모두 보고 다시 찾기$/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /^위험 높음 \d+개 숨김/ })).toHaveCount(0);
  });

  test('결과가 없을 때 별 기준을 풀면 새로 보인 결과 수를 센다', async ({ page }) => {
    // words only pdf-merge-lite has, whose repo (42 stars) is below the star minimum
    await search(page, 'order given');
    await page.getByRole('button', { name: /이번만 풀고 다시 찾기$/ }).click();
    await expect(page.getByRole('link', { name: 'pdf-merge-lite', exact: true })).toBeVisible();
    await expect(stop(page)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^별 제한 없이 보는 중/ })).toContainText('새로 보인 결과 1개');
  });

  test('별 기준을 푼 뒤 다른 칩으로 다시 찾아도 새로 보인 결과는 별 기준 미만인 것만 센다', async ({ page }) => {
    // the community marketplace: pdf-merge-lite (42 stars) is below the star minimum, install-anything is 위험 높음
    await page.goto('/?marketplace=claude-community');
    const results = page.locator('.results');
    await expect(results.getByRole('link', { name: 'react-performance', exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(stop(page)).toHaveCount(0, { timeout: 30_000 });
    await page.getByRole('button', { name: /^별 기준 없이 다시 찾기/ }).click();
    await expect(results.getByRole('link', { name: 'pdf-merge-lite', exact: true })).toBeVisible();
    await expect(stop(page)).toHaveCount(0, { timeout: 30_000 });
    const lifted = page.getByRole('button', { name: /^별 제한 없이 보는 중/ });
    await expect(lifted).toContainText('새로 보인 결과 1개');
    // the risk chip reads the view again under the same lift: install-anything (8,800 stars) is not what the lift brought
    await page.getByRole('button', { name: /^위험 높음 \d+개 숨김 · 보기$/ }).click();
    await expect(results.getByRole('link', { name: 'install-anything', exact: true })).toBeVisible();
    await expect(stop(page)).toHaveCount(0, { timeout: 30_000 });
    await expect(lifted).toContainText('새로 보인 결과 1개');
  });

  test('카드 메뉴로 결과의 저장소를 모두 숨기면 필터 탓을 하지 않는다', async ({ page }) => {
    // a repo no other test reads; its one skill fills this browse view
    const repo = 'sf-e2e-popular/react-kit';
    await page.goto(`/?repo=${repo}`);
    const results = page.locator('.results');
    await expect(results.getByRole('link', { name: 'react-performance', exact: true })).toBeVisible();
    try {
      await page.getByLabel(`${repo} 저장소 메뉴`).click();
      await page.getByRole('button', { name: '이 저장소 숨기기', exact: true }).click();
      await expect(results).toContainText('숨긴 스킬만 있습니다. 위의 칩을 눌러 보이게 하세요.');
      await expect(page.getByRole('button', { name: '필터 초기화', exact: true })).toHaveCount(0);
      const chip = page.getByRole('button', { name: '숨긴 저장소 1개 · 보기', exact: true });
      await expect(chip).toBeVisible();
      // no card is left to take the focus from the one that went away: the chip that shows them again takes it
      await expect(chip).toBeFocused();
    } finally {
      // the e2e server's preferences are shared by the tests after this one
      await page.evaluate((key) => fetch(`/api/prefs/owners/${encodeURIComponent(key)}`, { method: 'DELETE', headers: { 'X-Skill-Finder': '1' } }).then((r) => r.status), repo);
    }
  });

  test('카드 메뉴를 키보드로 쓰면 포커스가 사라지지 않는다', async ({ page }) => {
    // the owner's skills by downloads: react-performance (react-kit), then pdf-forms and pdf-ocr (pdf-toolkit)
    await page.goto('/?owner=sf-e2e-popular');
    const results = page.locator('.results');
    await expect(results.getByRole('link', { name: 'pdf-ocr', exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(stop(page)).toHaveCount(0, { timeout: 30_000 });
    try {
      // Enter on the menu's button opens it, Tab goes to its first item
      const kit = page.getByLabel('sf-e2e-popular/react-kit 저장소 메뉴');
      await kit.press('Enter');
      await page.keyboard.press('Tab');
      await expect(page.getByRole('button', { name: '이 저장소 숨기기', exact: true })).toBeFocused();
      await page.keyboard.press('Enter');
      // the card leaves with its menu: the card now in its place takes the focus, not <body>
      await expect(results.getByRole('link', { name: 'react-performance', exact: true })).toHaveCount(0);
      await expect(results.getByRole('link', { name: 'pdf-forms', exact: true })).toBeFocused();
      // an item that keeps the card closes the menu and hands the focus back to its button, as Esc does
      const toolkit = page.getByLabel('sf-e2e-popular/pdf-toolkit 저장소 메뉴').first();
      await toolkit.press('Enter');
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      await expect(page.getByRole('button', { name: '이 제작자 믿기 (sf-e2e-popular)', exact: true })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(toolkit).toBeFocused();
      await expect(page.locator('details.owner-menu[open]')).toHaveCount(0);
    } finally {
      // the e2e server's preferences are shared by the tests after this one
      await page.evaluate(
        (keys) => Promise.all(keys.map((key) => fetch(`/api/prefs/owners/${encodeURIComponent(key)}`, { method: 'DELETE', headers: { 'X-Skill-Finder': '1' } }).then((r) => r.status))),
        ['sf-e2e-popular/react-kit', 'sf-e2e-popular'],
      );
    }
  });
});
