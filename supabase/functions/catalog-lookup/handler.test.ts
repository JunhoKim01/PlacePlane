import { handleCatalogLookup } from './handler.ts';

function equal(actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Unexpected value: ${JSON.stringify(actual)}`);
  }
}

Deno.test('catalog lookup verifies operators and matches precise areas without mixing lots or types', async () => {
  const env = {
    SUPABASE_URL: 'https://auth.example.test',
    SUPABASE_PUBLISHABLE_KEYS: '{"default":"fixture-publishable"}',
    MOLIT_SERVICE_KEY: 'fixture%2Bsecret%3D',
  };
  const originalEnv = Object.keys(env).map(key => [key, Deno.env.get(key)] as const);
  Object.entries(env).forEach(([key, val]) => Deno.env.set(key, val));
  const fetchBefore = globalThis.fetch;
  let operator = false;
  let upstreamCalls = 0;
  let upstreamReject = false;
  let failSomeMonths = false;
  const requestedMonths = new Set<string | null>();
  const complex = {
    code: 'A14319311', name: '테스트우성7차', district: '11215', dong: '자양동', region: '서울특별시 광진구 자양동',
  };
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    if (url.hostname === 'auth.example.test') {
      return Response.json({ app_metadata: { catalog_operator: operator } });
    }
    upstreamCalls++;
    equal(url.searchParams.get('serviceKey'), 'fixture+secret=');
    if (upstreamReject) return new Response(null, { status: 403 });
    if (url.pathname.endsWith('getSidoAptList4')) {
      const row = {
        kaptCode: 'A14319311', kaptName: '테스트우성7차', bjdCode: '1121510500',
        as1: '서울특별시', as2: '광진구', as3: '자양동',
      };
      const items = url.searchParams.get('pageNo') === '1' ? [row] : [{ ...row, kaptName: '무관 단지', kaptCode: 'other' }];
      return Response.json({ header: { resultCode: '00' }, body: { items, numOfRows: 1, totalCount: 2 } });
    }
    equal(url.searchParams.get('LAWD_CD'), '11215');
    const month = url.searchParams.get('DEAL_YMD');
    requestedMonths.add(month);
    if (failSomeMonths && month === [...requestedMonths][0]) {
      return new Response('<OpenAPI_ServiceResponse><cmmMsgHeader><returnReasonCode>04</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>');
    }
    if (upstreamCalls > 3) {
      return new Response('<response><header><resultCode>000</resultCode></header><body><items/><totalCount>0</totalCount></body></response>');
    }
    const rows = [
      [complex.name, '자양동', '783-1', '59.8123', ''],
      [complex.name, '자양동', '783-1', '59.8123', ''],
      [complex.name, '자양동', '783-1', '59.8130', ''],
      [complex.name, '자양동', '111-2', '84.123456', ''],
      [complex.name, '자양동', '783-1', '99.99', 'O'],
      [complex.name, '구의동', '783-1', '77.77', ''],
      ['다른 단지', '자양동', '783-1', '66.66', ''],
    ];
    return new Response(`<response><header><resultCode>000</resultCode></header><body><items>
      ${rows.map(([name, dong, lot, area, cancel]) => `<item><aptNm>${name}</aptNm><umdNm>${dong}</umdNm><jibun>${lot}</jibun><excluUseAr>${area}</excluUseAr><cdealType>${cancel}</cdealType></item>`).join('')}
      </items><numOfRows>1000</numOfRows><totalCount>${rows.length}</totalCount></body></response>`);
  };
  function request(body: unknown, token = true) {
    return handleCatalogLookup(new Request('https://edge.example.test/catalog-lookup', {
      method: 'POST',
      headers: token ? { Authorization: 'Bearer fixture-token' } : {},
      body: JSON.stringify(body),
    }));
  }
  const lookup = { action: 'complexes', province: '11', name: '테스트 우성' };
  try {
    equal((await request(lookup, false)).status, 401);
    equal((await request(lookup)).status, 403);
    equal(upstreamCalls, 0);
    operator = true;
    equal(await (await request(lookup)).json(), { complexes: [complex] });
    equal(await (await request({ action: 'areas', complex })).json(), {
      addresses: [
        { address: '서울특별시 광진구 자양동 111-2', areas: ['84.123456'] },
        { address: '서울특별시 광진구 자양동 783-1', areas: ['59.8123', '59.8130'] },
      ],
      failedMonths: [],
    });
    equal(upstreamCalls, 8);
    failSomeMonths = true;
    const partial = await request({ action: 'areas', complex });
    equal(partial.status, 200);
    equal(await partial.json(), { addresses: [], failedMonths: [[...requestedMonths][0]] });
    upstreamReject = true;
    const failed = await request(lookup);
    equal(failed.status, 502);
    equal((await failed.text()).includes('fixture'), false);
    Deno.env.delete('MOLIT_SERVICE_KEY');
    equal((await request(lookup)).status, 503);
    equal(upstreamCalls, 15);
  } finally {
    globalThis.fetch = fetchBefore;
    for (const [key, original] of originalEnv) {
      if (original === undefined) Deno.env.delete(key);
      else Deno.env.set(key, original);
    }
  }
});
