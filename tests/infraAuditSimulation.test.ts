import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createApiApp } from '../src/server/createApp.ts';
import {
  BILLING_CATALOG,
  verifyMercadoPagoWebhookSignature,
  getBankTransferInstructions,
} from '../src/services/billingService.ts';
import {
  SAAS_PLANS,
  resolveEffectiveModules,
  resolvePlanConfig,
  type PymePlanSlug,
} from '../src/services/saasPlans.ts';
import { validateArgentineCuit, formatCuit, mapBcraSituationLabel } from '../src/services/kybService.ts';
import {
  calculateTaxBreakdownFromNet,
  calculateTaxBreakdownFromGross,
  formatServicePrice,
} from '../src/lib/taxPricing.ts';
import { parseExpiryDaysRemaining } from '../src/services/vpsWorkerService.ts';
import { haversineKm } from '../src/lib/patagoniaRouting.ts';
import type { B2BCompanyRecord } from '../src/lib/b2bDirectoryData.ts';
import {
  buildCompanyVCard,
  buildCompanyGpx,
  buildCompanyGeoJson,
} from '../src/lib/mobileDirectoryDownloads.ts';

let server: http.Server;
let baseUrl = '';

before(async () => {
  const { app } = createApiApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr !== 'string') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

test('CORS rejection returns structured 403 JSON without HTML stack trace leak', async () => {
  const res = await fetch(`${baseUrl}/api/health`, {
    headers: { Origin: 'https://phishing-xpatagonia.example' },
  });
  assert.equal(res.status, 403);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  const contentType = res.headers.get('content-type') || '';
  assert.match(contentType, /application\/json/);
  const body = await res.json();
  assert.equal(body.error, 'Origin not allowed by CORS');
});

test('Malformed JSON payload returns clean 400 JSON instead of HTML error dump', async () => {
  const res = await fetch(`${baseUrl}/api/public/rfq-lead`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"company": broken-json',
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error, 'Invalid JSON payload');
});

test('MercadoPago HMAC-SHA256 webhook simulation verifies authentic signatures and blocks tampering', async () => {
  const secret = 'mp-prod-webhook-secret-sim-2026';
  const dataId = '8844221199';
  const requestId = 'req-xpt-sim-001';
  const ts = '1795718000';
  const manifest = `id:${dataId};request-id:${requestId};ts:${ts};`;
  const v1 = crypto.createHmac('sha256', secret).update(manifest).digest('hex');

  assert.equal(
    verifyMercadoPagoWebhookSignature({
      signatureHeader: `ts=${ts},v1=${v1}`,
      requestIdHeader: requestId,
      dataId,
      secret,
    }),
    true
  );

  // Tampered dataId must fail
  assert.equal(
    verifyMercadoPagoWebhookSignature({
      signatureHeader: `ts=${ts},v1=${v1}`,
      requestIdHeader: requestId,
      dataId: '8844221100',
      secret,
    }),
    false
  );

  // Tampered request-id must fail
  assert.equal(
    verifyMercadoPagoWebhookSignature({
      signatureHeader: `ts=${ts},v1=${v1}`,
      requestIdHeader: 'req-spoofed',
      dataId,
      secret,
    }),
    false
  );

  // HTTP end-to-end simulation with MP_WEBHOOK_SECRET configured
  const prevSecret = process.env.MP_WEBHOOK_SECRET;
  process.env.MP_WEBHOOK_SECRET = secret;
  try {
    const validRes = await fetch(`${baseUrl}/api/webhooks/mercadopago`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-signature': `ts=${ts},v1=${v1}`,
        'x-request-id': requestId,
      },
      body: JSON.stringify({ data: { id: dataId } }),
    });
    assert.equal(validRes.status, 200);
    const body = await validRes.json();
    assert.equal(body.received, true);

    const forgedRes = await fetch(`${baseUrl}/api/webhooks/mercadopago`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-signature': `ts=${ts},v1=${'0'.repeat(64)}`,
        'x-request-id': requestId,
      },
      body: JSON.stringify({ data: { id: dataId } }),
    });
    assert.equal(forgedRes.status, 401);
  } finally {
    if (prevSecret === undefined) delete process.env.MP_WEBHOOK_SECRET;
    else process.env.MP_WEBHOOK_SECRET = prevSecret;
  }
});

test('Odoo bidirectional webhook supports Autonomo membership sync with shared secret', async () => {
  const prevSecret = process.env.ODOO_WEBHOOK_SECRET;
  process.env.ODOO_WEBHOOK_SECRET = 'odoo-sim-secret-999';
  try {
    const res = await fetch(`${baseUrl}/api/webhooks/odoo`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-odoo-webhook-secret': 'odoo-sim-secret-999',
      },
      body: JSON.stringify({
        event: 'odoo.subscription.updated',
        membership: 'Autonomo',
        invoiceRef: 'FC-A-0001-00004321',
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.received?.payload?.membership, 'Autonomo');
  } finally {
    if (prevSecret === undefined) delete process.env.ODOO_WEBHOOK_SECRET;
    else process.env.ODOO_WEBHOOK_SECRET = prevSecret;
  }
});

test('ARCA CUIT modulus-11 validation and BCRA situation mapping work accurately', () => {
  // Valid Argentine CUITs (YPF, AFIP, valid synthetic 20/27/30 CUITs)
  assert.equal(validateArgentineCuit('30-54668997-9'), true);
  assert.equal(validateArgentineCuit('33-69345023-9'), true);
  assert.equal(validateArgentineCuit('20-12345678-6'), true);
  // Altered check digits must fail
  assert.equal(validateArgentineCuit('30-54668997-0'), false);
  assert.equal(validateArgentineCuit('33-69345023-1'), false);
  assert.equal(validateArgentineCuit('12345'), false);

  assert.equal(formatCuit('30546689979'), '30-54668997-9');
  assert.match(mapBcraSituationLabel(1), /Normal/);
  assert.match(mapBcraSituationLabel(5), /Irrecuperable/);
  assert.match(mapBcraSituationLabel(null), /Sin deudas/);
});

test('SaaS plans, billing catalog, and module entitlements remain consistent across all tiers', () => {
  const tiers: PymePlanSlug[] = ['gratis', 'autonomo', 'pro', 'corporativo'];
  for (const slug of tiers) {
    const plan = resolvePlanConfig(slug);
    assert.equal(plan.slug, slug);
    assert.ok(plan.seatLimit >= 1);
  }

  assert.equal(SAAS_PLANS.autonomo.seatLimit, 1);
  assert.equal(BILLING_CATALOG.autonomo.amountArs, 24900);
  assert.equal(BILLING_CATALOG.pro.amountArs, 65000);
  assert.equal(BILLING_CATALOG.corporativo.amountArs, 140000);
  assert.equal(BILLING_CATALOG.logistica_flota.amountArs, 95000);

  const proModules = resolveEffectiveModules({
    planSlug: 'pro',
    rawActiveModules: [],
    logisticsPlanActive: false,
  });
  assert.equal(proModules.includes('ecommerce_b2b'), true);
  assert.equal(proModules.includes('logistica_flota'), false);

  const proWithLogistics = resolveEffectiveModules({
    planSlug: 'pro',
    rawActiveModules: [],
    logisticsPlanActive: true,
  });
  assert.equal(proWithLogistics.includes('logistica_flota'), true);

  const bank = getBankTransferInstructions();
  assert.equal(typeof bank.bank, 'string');
  assert.equal(typeof bank.holder, 'string');
});

test('Patagonia corridors Haversine routing, fleet expiry, and tax breakdown simulation', () => {
  // Neuquén Capital (-38.9516, -68.0591) -> Añelo (-38.3522, -68.7897)
  const nqnToAneloKm = haversineKm(-38.9516, -68.0591, -38.3522, -68.7897);
  assert.ok(nqnToAneloKm > 80 && nqnToAneloKm < 110, `Expected ~92km straight-line, got ${nqnToAneloKm}`);

  // Comodoro Rivadavia (-45.8641, -67.4966) -> Caleta Olivia (-46.4393, -67.5283)
  const crToCoKm = haversineKm(-45.8641, -67.4966, -46.4393, -67.5283);
  assert.ok(crToCoKm > 55 && crToCoKm < 75, `Expected ~64km straight-line, got ${crToCoKm}`);

  // Fleet expiry boundary checks relative to fixed UTC reference
  const now = new Date('2026-11-26T12:00:00Z');
  assert.equal(parseExpiryDaysRemaining('2026-11-25', now), -1);
  assert.equal(parseExpiryDaysRemaining('2026-11-26', now), 0);
  assert.equal(parseExpiryDaysRemaining('2026-12-11', now), 15);

  // Tax math simulation for multi-rate Patagonian services (21% standard, 10.5% bienes de capital, 27% energía)
  const netToGross21 = calculateTaxBreakdownFromNet(100000, 21);
  assert.equal(netToGross21.grossPrice, 121000);
  assert.equal(netToGross21.taxAmount, 21000);

  const grossToNet105 = calculateTaxBreakdownFromGross(110500, 10.5);
  assert.equal(grossToNet105.netPrice, 100000);
  assert.equal(grossToNet105.taxAmount, 10500);

  const netToGross27 = calculateTaxBreakdownFromNet(200000, 27);
  assert.equal(netToGross27.grossPrice, 254000);
  assert.match(formatServicePrice(254000), /254\.000/);
});

test('Public directory API masks sensitive fields & billing/directory endpoints respect security boundaries', async () => {
  const dirRes = await fetch(`${baseUrl}/api/directory`);
  assert.equal(dirRes.status, 200);
  const dirBody = await dirRes.json();
  assert.ok(Array.isArray(dirBody.companies));
  assert.ok(dirBody.companies.length >= 10);

  for (const company of dirBody.companies) {
    assert.equal(company.protectedMasked, true);
    assert.equal(company.cuit, '••-••••••••-•');
    assert.equal(company.email, '');
    assert.equal(company.phone, '');
    assert.equal(company.whatsapp, '');
    if (Array.isArray(company.serviceItems)) {
      for (const svc of company.serviceItems) {
        assert.equal(svc.netPrice, 0);
        assert.equal(svc.grossPrice, 0);
      }
    }
  }

  const billingRes = await fetch(`${baseUrl}/api/billing/config`);
  assert.equal(billingRes.status, 200);
  const billingBody = await billingRes.json();
  assert.ok(billingBody.catalog.some((c: any) => c.slug === 'autonomo' && c.amountArs === 24900));

  const adminRes = await fetch(`${baseUrl}/api/admin/directory-control`);
  assert.equal(adminRes.status, 401);
});

test('PWA icon assets, vercel.json routing rules, and mobile export formats are valid', () => {
  const root = process.cwd();
  for (const icon of [
    'public/pwa-192x192.png',
    'public/pwa-512x512.png',
    'public/pwa-maskable-512x512.png',
    'public/apple-touch-icon.png',
  ]) {
    const abs = path.join(root, icon);
    assert.equal(fs.existsSync(abs), true, `Missing PWA icon ${icon}`);
    const buf = fs.readFileSync(abs);
    assert.ok(buf.length > 5000, `${icon} unexpectedly small (${buf.length} bytes)`);
    // PNG magic bytes: 89 50 4E 47
    assert.equal(buf[0], 0x89);
    assert.equal(buf[1], 0x50);
    assert.equal(buf[2], 0x4e);
    assert.equal(buf[3], 0x47);
  }

  const vercelJson = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  assert.ok(Array.isArray(vercelJson.rewrites));
  assert.equal(vercelJson.rewrites[0].source, '/api/(.*)');
  assert.equal(vercelJson.rewrites[0].destination, '/api');

  const sampleActor: B2BCompanyRecord = {
    id: 'sim-actor-1',
    entityType: 'empresa',
    name: 'Patagonia Fluidos S.R.L.',
    cuit: '30-71555444-2',
    tier: 'pro',
    tierPriority: 2,
    tierLabel: 'Plan Pro Industrial',
    verified: true,
    category: 'Energía',
    subcategories: ['Válvulas API 6D'],
    province: 'Neuquén',
    city: 'Añelo',
    employeeCount: '25-50',
    serviceModality: 'Presencial',
    publicSummary: 'Servicios de instrumentación y válvulas en Vaca Muerta.',
    contactName: 'Martín Herrera',
    contactRole: 'Gerente de Operaciones',
    email: 'ventas@patagoniafluidos.com.ar',
    phone: '+54 299 444-1122',
    whatsapp: '+5492994441122',
    website: 'https://patagoniafluidos.com.ar',
    certifications: ['ISO 9001'],
    paymentTerms: 'Factura A 30 días',
    creditRating: 'Situación 1 BCRA',
    adnComercial: {
      ofrece: ['Válvulas API 6D'],
      demanda: ['Transporte pesado'],
      corredorLogistico: 'Corredor Vaca Muerta',
      ciudadBase: 'Añelo',
      lat: -38.3522,
      lng: -68.7897,
    },
  };

  const vcf = buildCompanyVCard(sampleActor);
  assert.match(vcf, /BEGIN:VCARD/);
  assert.match(vcf, /GEO:-38\.352200;-68\.789700/);
  assert.match(vcf, /END:VCARD/);

  const gpx = buildCompanyGpx(sampleActor);
  assert.match(gpx, /<wpt lat="-38\.352200" lon="-68\.789700">/);

  const geo = JSON.parse(buildCompanyGeoJson(sampleActor));
  assert.equal(geo.type, 'FeatureCollection');
  assert.deepEqual(geo.features[0].geometry.coordinates, [-68.7897, -38.3522]);
});
