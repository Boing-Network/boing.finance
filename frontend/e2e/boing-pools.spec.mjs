import { test, expect } from '@playwright/test';
import {
  NATIVE_CONSTANT_PRODUCT_RESERVE_A_KEY_HEX,
  NATIVE_CONSTANT_PRODUCT_RESERVE_B_KEY_HEX,
  NATIVE_CONSTANT_PRODUCT_SWAP_FEE_BPS_KEY_HEX,
  NATIVE_CONSTANT_PRODUCT_TOKEN_A_KEY_HEX,
  NATIVE_CONSTANT_PRODUCT_TOKEN_B_KEY_HEX,
  NATIVE_CONSTANT_PRODUCT_TOTAL_LP_KEY_HEX,
  boingTokenBalanceStorageKeyHex,
  nativeAmmLpBalanceStorageKeyHex,
} from '@boing-network/boing-sdk';

/**
 * Simple Pools / Your liquidity tabs against a mocked chain: two custody pools (FV2C/USDC, USDC/tBOING),
 * a wallet holding 1% of USDC/tBOING. Checks cards, search, add auto-fill + share, remove presets, and that
 * no raw hex is visible unless "Details" is opened. Screenshots go to E2E_SHOT_DIR when set.
 */
const ACCOUNT = `0x${'11'.repeat(32)}`;
const USDC = '0x9e706286bd09cfbdcc665ff13977ef53e2c2a99ab3f7eb9c05983b22b3c32014';
const TB = '0xcd38b806cb44ce38b2f19f61fbf25aec32e1988d196fee4887c759f5f8cbc2f3';
const FV = '0x31357854f6371c8bafac0ff20296608d87db532bef06de8066d1fdd32c824b4e';
const P1 = '0x97c6a9409904b3588db867643c89aa8696c1f9e4b20d0dfef309e621215c3158';
const P2 = '0x9261b793dd4dcfbd7a0583b19b525f34910ecd5ce6b34d0520b3e8351b20c02e';
const SHOTS = process.env.E2E_SHOT_DIR || '';

const u128 = (n) => `0x${'0'.repeat(32)}${BigInt(n).toString(16).padStart(32, '0')}`;
const POOLS = [
  { poolHex: P1, tokenAHex: USDC, tokenBHex: TB, reserveA: 100350, reserveB: 99719, totalLp: 100000, feeBps: 30, mine: 1000 },
  { poolHex: P2, tokenAHex: FV, tokenBHex: USDC, reserveA: 1000, reserveB: 100, totalLp: 316, feeBps: 30, mine: 0 },
];
const storage = new Map();
for (const p of POOLS) {
  const set = (k, v) => storage.set(`${p.poolHex}|${k.toLowerCase()}`, v);
  set(NATIVE_CONSTANT_PRODUCT_RESERVE_A_KEY_HEX, u128(p.reserveA));
  set(NATIVE_CONSTANT_PRODUCT_RESERVE_B_KEY_HEX, u128(p.reserveB));
  set(NATIVE_CONSTANT_PRODUCT_TOTAL_LP_KEY_HEX, u128(p.totalLp));
  set(NATIVE_CONSTANT_PRODUCT_SWAP_FEE_BPS_KEY_HEX, u128(p.feeBps));
  set(NATIVE_CONSTANT_PRODUCT_TOKEN_A_KEY_HEX, p.tokenAHex);
  set(NATIVE_CONSTANT_PRODUCT_TOKEN_B_KEY_HEX, p.tokenBHex);
  set(nativeAmmLpBalanceStorageKeyHex(ACCOUNT), u128(p.mine));
}
for (const t of [USDC, TB, FV]) storage.set(`${t}|${boingTokenBalanceStorageKeyHex(ACCOUNT).toLowerCase()}`, u128(5000));
const TOKENS = [
  { id: FV, symbol: 'FV2C', name: 'FinV2Check', decimals: 0 },
  { id: USDC, symbol: 'USDC', name: 'Testnet USD Coin', decimals: 0 },
  { id: TB, symbol: 'BOING', name: 'Boing Token', decimals: 0 },
];

function answer(call) {
  const m = call?.method;
  const p = call?.params || [];
  // Storage above models legacy token balances. Never mix live contract
  // layouts or account data into this fixture, including in mixed batches.
  if (m === 'boing_getContractCode') return { bytecode: '0x' };
  if (m === 'boing_chainId') return 6913;
  if (m === 'boing_chainHeight') return 1;
  if (m === 'boing_getAccount') return { balance: '0', nonce: 0 };
  if (m === 'boing_getNetworkInfo') return { chain_id: 6913, head_height: 1 };
  if (m === 'boing_listDexPools') {
    return { pools: POOLS.map((x) => ({ ...x, reserveA: String(x.reserveA), reserveB: String(x.reserveB), tokenADecimals: 0, tokenBDecimals: 0 })), nextCursor: null };
  }
  if (m === 'boing_listDexTokens') return { tokens: TOKENS, nextCursor: null };
  if (m === 'boing_getDexToken') return TOKENS.find((t) => t.id === String(p[0]?.id ?? p[0]).toLowerCase()) ?? null;
  if (m === 'boing_simulateContractCall' || m === 'boing_simulateCall') return { success: false, error: 'e2e probe: custody pool' };
  if (m === 'boing_getContractStorage') {
    const [c, k] = p;
    return { value: storage.get(`${String(c).toLowerCase()}|${String(k).toLowerCase()}`) ?? u128(0) };
  }
  return undefined;
}

async function mockChain(page) {
  await page.context().route(
    (url) => /\/api\/boing-rpc|testnet-rpc\.boing\.network/.test(url.href),
    async (route) => {
      const req = route.request();
      const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      let body = null;
      try {
        body = req.postDataJSON();
      } catch {
        /* not JSON */
      }
      const calls = Array.isArray(body) ? body : [body];
      const out = calls.map((call) => {
        const result = answer(call);
        const reply = { jsonrpc: '2.0', id: call?.id ?? null };
        return result === undefined
          ? { ...reply, error: { code: -32601, message: 'Method outside pool fixture' } }
          : { ...reply, result };
      });
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: cors,
        body: JSON.stringify(Array.isArray(body) ? out : out[0]),
      });
    }
  );
}

async function wallet(page) {
  await page.addInitScript(({ account }) => {
    localStorage.setItem('boing_onboarding_completed', 'true');
    localStorage.setItem('walletConnected', 'true');
    localStorage.setItem('walletType', 'boingExpress');
    localStorage.removeItem('userDisconnected');
    const provider = {
      isBoing: true,
      isBoingExpress: true,
      request: async ({ method }) => {
        if (method === 'boing_chainId' || method === 'eth_chainId') return '0x1b01';
        if (['boing_accounts', 'eth_accounts', 'boing_requestAccounts', 'eth_requestAccounts'].includes(method)) return [account];
        if (method === 'boing_signMessage' || method === 'personal_sign') return `0x${'ab'.repeat(64)}`;
        throw new Error(`E2E mock: unhandled ${method}`);
      },
      on: () => {},
      removeListener: () => {},
    };
    window.boing = provider;
    window.ethereum = provider;
  }, { account: ACCOUNT });
}

const shot = async (page, name) => SHOTS && page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false });
const noHex = async (loc) => expect(await loc.innerText()).not.toMatch(/0x[0-9a-f]{16,}/i);

// Keep repeat navigations under Playwright routing. A registered worker
// can serve a cached document or intercept calls before the RPC fixture.
test.use({ serviceWorkers: 'block' });

test.describe('Simple Pools and Your liquidity', () => {
  test.beforeEach(async ({ page }) => {
    await mockChain(page);
    await page.setViewportSize({ width: 1280, height: 1000 });
  });

  test('pool cards, search, details expander', async ({ page }) => {
    test.setTimeout(180_000);
    await wallet(page);
    // The old Swap → Pools tab link redirects to the Pools page.
    await page.goto('/swap?noIntro=1&nativeTradeTab=pools');
    await expect(page).toHaveURL(/\/pools\?noIntro=1$/, { timeout: 60_000 });
    await expect(page.getByTestId('boing-pools-section')).toBeVisible({ timeout: 90_000 });
    await expect(page.getByTestId('pools-tab-all')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('pools-tab-liquidity')).toHaveText('Your liquidity');
    const tab = page.getByTestId('boing-pools-tab');
    await expect(tab).toBeVisible({ timeout: 90_000 });
    const cards = page.getByTestId('pool-card');
    await expect(cards).toHaveCount(2, { timeout: 60_000 });
    expect((await page.getByTestId('pool-pair').allInnerTexts()).sort()).toEqual(['FV2C / USDC', 'USDC / tBOING']);
    const fv = page.locator('[data-testid="pool-card"][data-pair="FV2C / USDC"]');
    const ut = page.locator('[data-testid="pool-card"][data-pair="USDC / tBOING"]');
    await expect(fv.getByTestId('pool-liquidity')).toHaveText('1,000 FV2C + 100 USDC');
    await expect(fv.getByTestId('pool-price')).toContainText('1 FV2C ≈ 0.1 USDC');
    await expect(ut.getByTestId('pool-liquidity')).toHaveText('100,350 USDC + 99,719 tBOING');
    await expect(ut.getByTestId('pool-price')).toContainText('1 USDC ≈ 0.9937 tBOING');
    await expect(ut.getByTestId('pool-share')).toContainText('1.00%');
    await ut.getByTestId('pool-price').click();
    await expect(ut.getByTestId('pool-price')).toContainText('1 tBOING ≈ 1.006 USDC');
    await expect(page.getByTestId('pool-create')).toBeVisible();
    await expect(page.getByTestId('pool-card-skeleton')).toHaveCount(0);
    await expect(tab).not.toContainText('Refreshing');
    await noHex(tab);
    await shot(page, 'pools-list');

    await page.getByTestId('pool-search').fill('fv2c');
    await expect(cards).toHaveCount(1);
    await expect(page.getByTestId('pool-pair')).toHaveText('FV2C / USDC');
    await shot(page, 'pools-search');
    await page.getByTestId('pool-search').fill('doge');
    await expect(page.getByTestId('pools-empty')).toContainText('No pool yet for that token — create one.');
    await page.getByTestId('pool-search').fill('');

    await fv.locator('summary', { hasText: 'Details' }).click();
    await expect(fv).toContainText(P2);
    await shot(page, 'pools-details-open');

    // Swap from a card opens the Swap page with that pair selected.
    await fv.getByTestId('pool-swap').click();
    await expect(page).toHaveURL(/\/swap/);
    await expect(page.getByTestId('boing-swap-card')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('swap-token-in')).toContainText('FV2C', { timeout: 60_000 });
    await expect(page.getByTestId('swap-token-out')).toContainText('USDC');
    // Swap keeps only Swap + Advanced.
    expect(await page.locator('#boing-native-trade [role="tab"]').allInnerTexts()).toEqual(['Swap', 'Advanced']);
  });

  test('your liquidity: position, remove presets, add auto-fill and share', async ({ page }) => {
    test.setTimeout(180_000);
    await wallet(page);
    // The old Swap → Your liquidity link redirects to the Pools page tab.
    await page.goto('/swap?noIntro=1&nativeTradeTab=liquidity');
    await expect(page).toHaveURL(/\/pools\?tab=liquidity&noIntro=1$/, { timeout: 60_000 });
    await expect(page.getByTestId('pools-tab-liquidity')).toHaveAttribute('aria-selected', 'true');
    const tab = page.getByTestId('boing-your-liquidity-tab');
    await expect(tab).toBeVisible({ timeout: 90_000 });
    await expect(page.getByTestId('liquidity-explainer')).toHaveText('Earn a share of swap fees by adding tokens to a pool.');
    const pos = page.getByTestId('position-card');
    await expect(pos).toHaveCount(1, { timeout: 60_000 });
    await expect(pos.getByTestId('position-share')).toHaveText('1.00% of pool');
    await expect(pos.getByTestId('position-back')).toHaveText('1,003 USDC + 997 tBOING');
    await noHex(tab);
    await shot(page, 'liquidity-positions');

    await pos.getByTestId('position-remove').click();
    const rm = page.getByTestId('remove-liquidity-panel');
    await rm.getByTestId('remove-preset-25').click();
    await expect(rm.getByTestId('remove-preview')).toContainText('250 USDC');
    await expect(rm.getByTestId('remove-preview')).toContainText('249 tBOING');
    await rm.getByTestId('remove-preset-75').click();
    await expect(rm.getByTestId('remove-preview')).toContainText('752 USDC');
    await rm.getByTestId('remove-preset-max').click();
    await expect(rm.getByTestId('remove-pct')).toHaveText('100%');
    await expect(rm.getByTestId('remove-preview')).toContainText('1,003 USDC');
    await expect(rm.getByTestId('remove-preview')).toContainText('997 tBOING');
    await expect(rm.getByTestId('remove-submit')).toBeEnabled();
    await shot(page, 'liquidity-remove-max');

    await rm.getByRole('button', { name: 'Close' }).click();

    // Add from an All pools card -> Your liquidity tab with FV2C / USDC prefilled.
    await page.getByTestId('pools-tab-all').click();
    await expect(page).toHaveURL(/\/pools\?noIntro=1$/);
    await page.locator('[data-testid="pool-card"][data-pair="FV2C / USDC"]').getByTestId('pool-add').click({ timeout: 90_000 });
    await expect(page).toHaveURL(/\/pools\?.*tab=liquidity/);
    await expect(page.getByTestId('pools-tab-liquidity')).toHaveAttribute('aria-selected', 'true');
    const add = page.getByTestId('add-liquidity-panel');
    await expect(add).toBeVisible();
    await add.getByTestId('add-amount-a').fill('100');
    await expect(add.getByTestId('add-amount-b')).toHaveValue('10');
    await expect(add.getByTestId('add-share')).toHaveText('8.93%');
    await add.getByTestId('add-amount-b').fill('20');
    await expect(add.getByTestId('add-amount-a')).toHaveValue('200');
    await expect(add.getByTestId('add-submit')).toHaveText('Add liquidity');
    await expect(add.getByTestId('add-submit')).toBeEnabled();
    await noHex(page.getByTestId('boing-your-liquidity-tab'));
    await shot(page, 'liquidity-add-preview');
    await add.getByTestId('add-amount-a').fill('999999');
    await expect(add.getByTestId('add-submit')).toHaveText('Insufficient balance');
    // A pair with no pool.
    await add.getByTestId('add-token-a').selectOption(FV);
    await add.getByTestId('add-token-b').selectOption(TB);
    await expect(add.getByTestId('add-no-pool')).toContainText('No pool yet — create one');
  });

  test('disconnected: connect prompt; advanced sections', async ({ page }) => {
    test.setTimeout(180_000);
    await page.addInitScript(() => localStorage.setItem('boing_onboarding_completed', 'true'));
    await page.goto('/pools?noIntro=1&tab=liquidity');
    await expect(page.getByTestId('boing-your-liquidity-tab')).toBeVisible({ timeout: 90_000 });
    await expect(page.getByTestId('liquidity-connect')).toBeVisible();
    await expect(page.getByTestId('liquidity-advanced-summary')).toContainText('Advanced');
    await expect(page.getByTestId('liquidity-advanced')).not.toHaveAttribute('open', '');
    await shot(page, 'liquidity-disconnected');
    // The old Liquidity page redirects here, keeping params (pool= becomes addPool=).
    await page.goto('/liquidity?noIntro=1&pool=0x' + 'ab'.repeat(32));
    await expect(page).toHaveURL(/\/pools\?tab=liquidity&addPool=0x(ab){32}&noIntro=1$/, { timeout: 60_000 });
    await expect(page.getByTestId('pools-tab-liquidity')).toHaveAttribute('aria-selected', 'true');
    await page.goto('/pools?noIntro=1&tab=liquidity');
    // All pools is public: cards load without a wallet.
    await page.getByTestId('pools-tab-all').click();
    await expect(page.getByTestId('pool-card')).toHaveCount(2, { timeout: 60_000 });
  });

  test('advanced: named sections with descriptions', async ({ page }) => {
    test.setTimeout(180_000);
    await wallet(page);
    await page.goto('/swap?noIntro=1&nativeTradeTab=advanced');
    for (const id of ['contracts', 'routing', 'legacy', 'readiness', 'indexer']) {
      await expect(page.getByTestId(`advanced-${id}`)).toBeVisible({ timeout: 90_000 });
    }
    await expect(page.getByTestId('advanced-contracts')).toContainText('Pool contracts & factory');
    await shot(page, 'advanced-sections');
  });

  test('swap picker: search by symbol, paste address, "No pool yet — create one"', async ({ page }) => {
    test.setTimeout(180_000);
    await wallet(page);
    await page.goto('/swap?noIntro=1');
    await expect(page.getByTestId('boing-swap-card')).toBeVisible({ timeout: 90_000 });
    await expect(page.getByTestId('swap-token-in')).not.toHaveText(/Select/, { timeout: 60_000 });
    await page.getByTestId('swap-token-out').click();
    await page.getByTestId('swap-token-search-out').fill('fv2');
    await expect(page.getByTestId('swap-token-option-FV2C')).toBeVisible();
    await expect(page.getByTestId('swap-token-option-USDC')).toHaveCount(0);
    await shot(page, 'picker-search-symbol');
    await page.getByTestId('swap-token-search-out').fill(FV);
    await expect(page.getByTestId('swap-token-option-FV2C')).toBeVisible();
    const NEW = `0x${'cd'.repeat(32)}`;
    await page.getByTestId('swap-token-search-out').fill(NEW);
    await expect(page.getByTestId('swap-token-no-pool')).toContainText('No pool yet — create one');
    await expect(page.getByTestId('swap-token-no-pool').getByRole('link')).toHaveAttribute('href', new RegExp(`/create-pool\\?token=${NEW}`));
    await shot(page, 'picker-paste-unlisted');
    await page.getByTestId('swap-token-search-out').fill('tboing');
    await page.getByTestId('swap-token-option-tBOING').click();
    await page.getByTestId('swap-token-in').click();
    await page.getByTestId('swap-token-search-in').fill('FV2C');
    await page.getByTestId('swap-token-option-FV2C').click();
    await page.getByTestId('swap-amount-in').fill('5');
    await expect(page.getByTestId('swap-no-pool')).toContainText('No pool yet — create one');
    await shot(page, 'swap-no-pool-pair');
  });
});

test('swap recovers a throttled balance without reloading the other token or the directory', async ({ page }) => {
  await mockChain(page);
  await wallet(page);
  const reads = [];
  await page.route(/\/api\/boing-rpc|testnet-rpc\.boing\.network/, async route => {
    const call = route.request().postDataJSON();
    if (call?.method === 'boing_getContractStorage' && [USDC, TB, FV].includes(call.params[0])) {
      reads.push(call.params[0]);
      if (reads.length === 1) {
        return route.fulfill({
          status: 429,
          headers: { 'access-control-allow-origin': '*' },
          json: { jsonrpc: '2.0', id: call.id, error: { code: -32016, message: 'Rate limited' } },
        });
      }
    }
    return route.fallback();
  });
  await page.goto('/swap?noIntro=1');
  await expect(page.getByText(/Balance: 5,?000/)).toHaveCount(2);
  expect(reads).toHaveLength(3);
  expect(new Set(reads).size).toBe(2);
  expect(reads[2]).toBe(reads[0]);
  await page.getByTestId('swap-flip').click();
  await expect(page.getByText(/Balance: 5,?000/)).toHaveCount(2);
  expect(reads).toHaveLength(3);
});

test('failed swap balance has an explicit retry and never displays a false zero', async ({ page }) => {
  await mockChain(page);
  await wallet(page);
  let failed = false;
  await page.route(/\/api\/boing-rpc|testnet-rpc\.boing\.network/, async route => {
    const call = route.request().postDataJSON();
    if (!failed && call?.method === 'boing_getContractStorage' && [USDC, TB, FV].includes(call.params[0])) {
      failed = true;
      return route.fulfill({
        status: 200,
        headers: { 'access-control-allow-origin': '*' },
        json: { jsonrpc: '2.0', id: call.id, error: { code: -32000, message: 'Unavailable storage' } },
      });
    }
    return route.fallback();
  });
  await page.goto('/swap?noIntro=1');
  await expect(page.getByText('Balance: Unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByText(/Balance: 5,?000/)).toHaveCount(2);
});
