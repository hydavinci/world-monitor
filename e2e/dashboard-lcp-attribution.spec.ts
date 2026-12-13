import { devices, expect, test, type Page } from '@playwright/test';
import type { LcpMarkSnapshot } from '../src/utils/lcp-debug';
import { publicPanelsWorkspaceStorage } from './public-workspace-fixture';

const { defaultBrowserType: mobileDefaultBrowserType, ...mobileDevice } = devices['iPhone 14 Pro Max'];
void mobileDefaultBrowserType;

type LcpDebugContext = {
  devicePixelRatio: number;
  theme: string;
  variant: string;
  viewport: { height: number; width: number };
  visibilityState: string;
};

type LcpDebugSnapshot = {
  context: LcpDebugContext;
  entries: Array<{
    context: LcpDebugContext;
    element: {
      closest: string;
      selector: string;
      tagName: string;
      text: string;
      textLength: number;
    } | null;
    resources: Array<{ category: string; count: number; transferSize: number }>;
    size: number;
    startTime: number;
    url: string;
  }>;
  marks: LcpMarkSnapshot[];
  resources: Array<{ category: string; count: number; transferSize: number }>;
};

declare global {
  interface Window {
    __wmLcpDebug?: {
      enabled: true;
      getSnapshot: () => LcpDebugSnapshot;
    };
  }
}

const DIGEST_GLOB = '**/api/news/v1/list-feed-digest*';

const installLcpDebug = async (page: Page): Promise<void> => {
  await page.route(DIGEST_GLOB, (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      categories: {
        politics: { items: [] },
        military: { items: [] },
        economy: { items: [] },
        climate: { items: [] },
        cyber: { items: [] },
        maritime: { items: [] },
      },
      feedStatuses: {},
      generatedAt: new Date(0).toISOString(),
      coverage: {
        state: 'partial',
        attemptedAt: new Date(0).toISOString(),
        itemsServed: 0,
        publisherCount: 0,
        feedTotal: 12,
        feedCompleted: 7,
        categoryTotal: 6,
        categoryCompleted: 0,
        categoryStates: {
          politics: 'missing',
          military: 'missing',
          economy: 'missing',
          climate: 'missing',
          cyber: 'missing',
          maritime: 'missing',
        },
        servedStale: false,
      },
    }),
  }));
  await page.addInitScript((workspaceStorage) => {
    localStorage.setItem('wm_lcp_debug', '1');
    localStorage.setItem('wm-layer-warning-dismissed', 'true');
    localStorage.setItem('worldmonitor-mission-preset-dismissed-v1', '1');
    for (const [key, value] of Object.entries(workspaceStorage)) {
      if (!localStorage.getItem(key)) localStorage.setItem(key, value);
    }
  }, publicPanelsWorkspaceStorage('full'));
};

const CORE_MARKS = [
  'wm:lcp-debug:installed',
  'wm:boot:app-construct',
  'wm:boot:app-init-start',
  'wm:layout:render-start',
  'wm:layout:shell-replaced',
  'wm:map:shell-shown',
];

const expectLcpDebug = async (page: Page): Promise<LcpDebugSnapshot> => {
  await expect.poll(async () => page.evaluate(() => Boolean(window.__wmLcpDebug?.enabled)), {
    message: 'LCP debug should install when explicitly enabled',
  }).toBe(true);

  await expect(page.locator('.header')).toBeVisible({ timeout: 30000 });
  await expect.poll(async () => page.evaluate(() => window.__wmLcpDebug?.getSnapshot().entries.length ?? 0), {
    message: 'LCP debug should capture at least one LCP entry',
    timeout: 10000,
  }).toBeGreaterThan(0);
  await expect.poll(async () => page.evaluate((expectedMarks) => {
    const marks = new Set(window.__wmLcpDebug?.getSnapshot().marks.map((mark) => mark.name) ?? []);
    return expectedMarks.every((mark) => marks.has(mark));
  }, CORE_MARKS), {
    message: 'LCP debug should capture post-hydration boot and map marks',
    timeout: 30000,
  }).toBe(true);

  return page.evaluate(() => window.__wmLcpDebug!.getSnapshot());
};

const expectCoreMarks = (snapshot: LcpDebugSnapshot): void => {
  const marks = new Set(snapshot.marks.map((mark) => mark.name));
  for (const mark of CORE_MARKS) expect(marks).toContain(mark);
};

const expectContext = (snapshot: LcpDebugSnapshot): void => {
  expect(snapshot.context.viewport.width).toBeGreaterThan(0);
  expect(snapshot.context.viewport.height).toBeGreaterThan(0);
  expect(snapshot.context.devicePixelRatio).toBeGreaterThan(0);
  expect(snapshot.context.visibilityState).toBeTruthy();
};

// Vocabulary produced by closestAttributionLabel(). '' is valid when the LCP
// element is outside every known container.
const KNOWN_ATTRIBUTION = new Set([
  '', 'shell-lcp', 'shell', 'map-container', 'map-section', 'map-renderer-shell', 'panel',
  'site-footer',
]);

const expectMeaningfulCandidate = (latest: LcpDebugSnapshot['entries'][number]): void => {
  expect(latest.element?.selector || latest.url).toBeTruthy();
  const closest = latest.element?.closest ?? '';
  expect(KNOWN_ATTRIBUTION.has(closest) || closest.startsWith('panel:')).toBe(true);
  // Raw text must stay redacted unless the explicit wm_lcp_text flag is set
  // (it is not set in these runs). The element's textLength still flows so
  // attribution can tell a text node apart without exposing its content.
  expect(latest.element?.text ?? '').toBe('');
};

test.describe('dashboard LCP attribution debug', () => {
  test.beforeEach(async ({ page }) => {
    await installLcpDebug(page);
  });

  test('reports fatal constructor failures to global error monitors', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('worldmonitor-variant', 'full');
      localStorage.setItem('worldmonitor-panel-layout-variant', 'full');
      // A malformed saved panel reproduces a failure before App.init() starts.
      localStorage.setItem('worldmonitor-panels', JSON.stringify({ 'live-news': null }));
    });
    const failure = page.waitForEvent('pageerror', (error) => error.message.includes("reading 'enabled'"));
    await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
    expect((await failure).name).toBe('TypeError');
    await expect(page.locator('.skeleton-shell')).toBeVisible();
    await expect(page.locator('#panelsGrid .panel')).toHaveCount(0);
  });

  test('captures final LCP candidate and boot marks on desktop', async ({ page }) => {
    await page.goto('/dashboard?wm_lcp_debug=1', { waitUntil: 'domcontentloaded' });
    const snapshot = await expectLcpDebug(page);
    const latest = snapshot.entries.at(-1);

    expectCoreMarks(snapshot);
    expectContext(snapshot);
    expect(latest).toBeTruthy();
    expect(latest!.startTime).toBeGreaterThanOrEqual(0);
    expect(latest!.size).toBeGreaterThan(0);
    expectMeaningfulCandidate(latest!);
    expect(latest!.context.viewport.width).toBeGreaterThan(0);
    expect(latest!.url).not.toContain('wms_');
    expect(latest!.url).not.toContain('token=');
  });
});

test.describe('dashboard LCP attribution debug on mobile', () => {
  test.use({
    ...mobileDevice,
    viewport: { width: 360, height: 780 },
    deviceScaleFactor: 2.625,
  });

  test.beforeEach(async ({ page }) => {
    await installLcpDebug(page);
  });

  test('captures final LCP candidate and boot marks on mobile', async ({ page }) => {
    await page.goto('/dashboard?wm_lcp_debug=1', { waitUntil: 'domcontentloaded' });
    const snapshot = await expectLcpDebug(page);
    const latest = snapshot.entries.at(-1);

    expectCoreMarks(snapshot);
    expectContext(snapshot);
    expect(latest).toBeTruthy();
    expect(latest!.startTime).toBeGreaterThanOrEqual(0);
    expect(latest!.size).toBeGreaterThan(0);
    expectMeaningfulCandidate(latest!);
    expect(latest!.context.viewport.width).toBeGreaterThan(0);
  });
});
