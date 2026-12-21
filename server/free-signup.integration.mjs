import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import pg from 'pg'
import { requiresPaymentForSignup } from './signup-billing-mode.mjs'

// The obsolete free-signup flag is deliberately passed by CI to prove that it
// cannot bypass production payment requirements. No Stripe credentials are used.
assert.equal(process.env.NODE_ENV, 'production')
assert.equal(process.env.SHOPVAX_REQUIRE_PAYMENT_ON_SIGNUP, '0')
assert.equal(requiresPaymentForSignup(), true)
assert.ok(process.env.DATABASE_URL)
const base = process.env.BASE_URL || 'http://127.0.0.1:3000'
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
const id = crypto.randomBytes(8).toString('hex')
const email = 'signup-free-' + id + '@example.test'

try {
  const register = await fetch(base + '/api/auth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Lojista Teste', email, password: 'SenhaDeTeste2026!',
      storeName: 'Cadastro livre ' + id, whatsapp: '71999990000', planCode: 'prata',
    }),
  })
  const registration = await register.json()
  assert.equal(register.status, 503, JSON.stringify(registration))
  assert.equal(registration.code, 'BILLING_NOT_CONFIGURED')
  assert.doesNotMatch(register.headers.get('set-cookie') || '', /(?:shopvax|atacado)_session=/)
  const user = await pool.query('SELECT id FROM users WHERE email=$1', [email])
  assert.equal(user.rowCount, 0, 'A flag antiga não pode liberar cadastro gratuito em produção')
  console.log('LEGACY_FREE_SIGNUP_FLAG_CANNOT_BYPASS_PAYMENT_OK')
} finally {
  await pool.end()
}
