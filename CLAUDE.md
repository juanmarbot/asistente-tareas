# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm install          # instalar dependencias
npm run dev          # desarrollo con auto-reload (nodemon)
npm start            # producción

# Stripe webhooks en local (requiere Stripe CLI)
stripe listen --forward-to localhost:3000/api/stripe/webhook
```

## Architecture

Full-stack Node.js/Express app with Supabase auth + Stripe payments.

```
asistente-tareas/
├── server.js           # Express backend (único punto de entrada)
├── schema.sql          # SQL para Supabase (ejecutar una vez en el dashboard)
├── .env                # Variables secretas (nunca commitear)
└── public/
    ├── index.html      # App principal (requiere sesión activa)
    ├── login.html      # Auth: login + registro (tabs en un solo formulario)
    └── pricing.html    # Página de precios con integración Stripe
```

## Backend routes (`server.js`)

| Método | Ruta | Auth | Descripción |
|---|---|---|---|
| GET | `/api/config` | No | Devuelve Supabase URL + anon key (seguro para el cliente) |
| GET | `/api/me` | Sí | Info del usuario: email, plan, uso del mes |
| POST | `/api/chat` | Sí | Llama a Claude (verifica límites antes) |
| POST | `/api/stripe/create-checkout` | Sí | Crea sesión de pago Stripe |
| POST | `/api/stripe/portal` | Sí | Crea sesión del portal de facturación |
| POST | `/api/stripe/webhook` | Raw body | Maneja eventos de Stripe (raw body, antes de `express.json()`) |

## Auth flow

1. `login.html` usa Supabase JS (CDN) + `/api/config` para obtener las credenciales
2. El token JWT de Supabase se envía en `Authorization: Bearer <token>` en cada llamada al backend
3. `requireAuth` middleware llama a `supabase.auth.getUser(token)` con la `service_role` key
4. `index.html` redirige a `login.html` si no hay sesión; el evento `SIGNED_OUT` también redirige

## Freemium system

- **Free**: 10 mensajes/mes (contador en tabla `usage`, columna `message_count`)
- **Pro**: ilimitado (plan `pro` + status `active` en tabla `subscriptions`)
- El límite se verifica en el servidor en `/api/chat` — no puede bypasearse desde el cliente
- `increment_usage()` es una función SQL atómica (evita race conditions con `ON CONFLICT DO UPDATE`)

## Database (Supabase)

Dos tablas — ver `schema.sql` para el DDL completo:

- `usage(user_id, month CHAR(7), message_count)` — clave única `(user_id, month)`
- `subscriptions(user_id, stripe_customer_id, stripe_subscription_id, plan, status)` — clave única `user_id`

La `service_role` key bypasea RLS automáticamente. El cliente frontend solo usa la `anon` key.

## Stripe webhook order

**Crítico**: el handler del webhook se registra con `express.raw()` ANTES de `express.json()`. Si se invierte el orden, la verificación de firma falla con 400.

```javascript
// ⚠️ Este orden importa
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), handler);
app.use(express.json());
```

## Setup local (primera vez)

1. Copiar `.env.example` → `.env` y rellenar las keys
2. En Supabase SQL Editor: ejecutar `schema.sql`
3. En Stripe: crear producto "TaskAI Pro" con precio $9/mes, copiar el `price_id` al `.env`
4. `npm install && npm run dev`
5. Para Stripe webhooks locales: `stripe listen --forward-to localhost:3000/api/stripe/webhook`

## Key decisions

- El `anon` key de Supabase es seguro de exponer en el cliente (es público por diseño); solo el `service_key` permanece en el servidor
- Las tareas se siguen guardando en `localStorage` del cliente (no en base de datos) — el backend solo gestiona auth, uso y pagos
- El frontend usa vanilla JS inline en cada HTML, sin bundler ni framework
