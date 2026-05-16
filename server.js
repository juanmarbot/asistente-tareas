'use strict';
require('dotenv').config();

const express    = require('express');
const cors       = require('cors');
const path       = require('path');
const rateLimit  = require('express-rate-limit');
const Anthropic  = require('@anthropic-ai/sdk');
const Stripe     = require('stripe');
const { createClient } = require('@supabase/supabase-js');

// ═══════════════════════════════════════════════════════════════
// CONFIG
// ═══════════════════════════════════════════════════════════════
const PORT    = Number(process.env.PORT) || 3000;
const APP_URL = process.env.APP_URL || `http://localhost:${PORT}`;

const FREE_LIMIT = 10; // mensajes/mes en plan gratuito

const SYSTEM_PROMPT = `Eres TaskAI, un asistente personal de productividad en español. Tu función es analizar el mensaje del usuario, identificar todas las tareas o actividades mencionadas y devolver un plan organizado con pasos detallados.

REGLAS:
- Identifica TODAS las tareas, incluso las menores.
- Para cada tarea, crea entre 3 y 6 pasos concretos y accionables.
- Prioridad: alta = urgente e importante, media = importante pero no urgente, baja = puede esperar.
- Categorías: trabajo, personal, salud, hogar, financiero, educación, otro.
- El campo estimatedTime debe ser realista (ej: "20 minutos", "1 hora").
- El campo message debe ser motivador y en español, máx 2 oraciones.
- Si el usuario solo conversa sin mencionar tareas, responde con tasks: [].

RESPONDE SIEMPRE ÚNICAMENTE CON JSON VÁLIDO, sin texto fuera del bloque JSON:
{"message":"Frase motivadora.","tasks":[{"title":"Nombre","description":"Descripción.","priority":"alta|media|baja","category":"trabajo|personal|salud|hogar|financiero|educación|otro","estimatedTime":"X min","steps":["Paso 1","Paso 2","Paso 3"]}]}`;

// ═══════════════════════════════════════════════════════════════
// CLIENTS
// ═══════════════════════════════════════════════════════════════
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const stripe = process.env.STRIPE_SECRET_KEY
    ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-06-20' })
    : null;

const supabase = createClient(
    process.env.SUPABASE_URL    || '',
    process.env.SUPABASE_SERVICE_KEY || ''
);

// ═══════════════════════════════════════════════════════════════
// EXPRESS SETUP
// ═══════════════════════════════════════════════════════════════
const app = express();

// ⚠️ Stripe webhook necesita raw body — debe ir ANTES de express.json()
app.post(
    '/api/stripe/webhook',
    express.raw({ type: 'application/json' }),
    handleStripeWebhook
);

app.use(express.json({ limit: '512kb' }));
app.use(cors({ origin: APP_URL }));
app.use(express.static(path.join(__dirname, 'public')));

// Rate limit global para /api/chat
const chatLimiter = rateLimit({
    windowMs: 60_000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Demasiadas solicitudes. Espera un momento.' }
});

// ═══════════════════════════════════════════════════════════════
// AUTH MIDDLEWARE
// ═══════════════════════════════════════════════════════════════
async function requireAuth(req, res, next) {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) {
        return res.status(401).json({ error: 'Autenticación requerida' });
    }
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) {
        return res.status(401).json({ error: 'Sesión inválida o expirada' });
    }
    req.user = user;
    next();
}

// ═══════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════
function currentMonth() {
    return new Date().toISOString().slice(0, 7); // YYYY-MM
}

async function getUserPlan(userId) {
    const { data } = await supabase
        .from('subscriptions')
        .select('plan, status, stripe_customer_id, stripe_subscription_id, current_period_end')
        .eq('user_id', userId)
        .maybeSingle();

    const isPro = data?.plan === 'pro' && data?.status === 'active';
    return { isPro, sub: data };
}

async function getMonthlyUsage(userId) {
    const month = currentMonth();
    const { data } = await supabase
        .from('usage')
        .select('message_count')
        .eq('user_id', userId)
        .eq('month', month)
        .maybeSingle();
    return { count: data?.message_count ?? 0, month };
}

// ═══════════════════════════════════════════════════════════════
// ROUTES
// ═══════════════════════════════════════════════════════════════

// Config pública — el anon key es seguro de exponer en el cliente
app.get('/api/config', (_req, res) => {
    res.json({
        supabaseUrl:     process.env.SUPABASE_URL     || '',
        supabaseAnonKey: process.env.SUPABASE_ANON_KEY || ''
    });
});

// Información del usuario autenticado
app.get('/api/me', requireAuth, async (req, res) => {
    try {
        const userId = req.user.id;
        const [{ isPro }, { count }] = await Promise.all([
            getUserPlan(userId),
            getMonthlyUsage(userId)
        ]);

        res.json({
            id:    userId,
            email: req.user.email,
            plan:  isPro ? 'pro' : 'free',
            usage: {
                count,
                limit:     isPro ? null : FREE_LIMIT,
                remaining: isPro ? null : Math.max(0, FREE_LIMIT - count)
            }
        });
    } catch (err) {
        console.error('[/api/me]', err.message);
        res.status(500).json({ error: 'Error al obtener datos del usuario' });
    }
});

// Chat con Claude (ruta principal)
app.post('/api/chat', requireAuth, chatLimiter, async (req, res) => {
    const { messages } = req.body;

    // Validación básica
    if (!Array.isArray(messages) || messages.length === 0) {
        return res.status(400).json({ error: 'Se requiere un array de mensajes' });
    }

    const validRoles = new Set(['user', 'assistant']);
    const malformed  = messages.some(
        m => !validRoles.has(m.role) || typeof m.content !== 'string' || m.content.length > 8_000
    );
    if (malformed) {
        return res.status(400).json({ error: 'Formato de mensajes inválido' });
    }

    try {
        const userId = req.user.id;
        const [{ isPro }, { count, month }] = await Promise.all([
            getUserPlan(userId),
            getMonthlyUsage(userId)
        ]);

        // Verificar límite del plan gratuito
        if (!isPro && count >= FREE_LIMIT) {
            return res.status(402).json({
                error:           'límite_alcanzado',
                message:         `Has utilizado tus ${FREE_LIMIT} consultas gratuitas de este mes. Actualiza a Pro para continuar.`,
                upgradeRequired: true
            });
        }

        // Llamar a Claude
        const response = await anthropic.messages.create({
            model:      'claude-haiku-4-5-20251001',
            max_tokens: 2048,
            system:     SYSTEM_PROMPT,
            messages:   messages.slice(-12)
        });

        const text = response.content[0]?.text ?? '';

        // Incrementar uso (fire-and-forget, no bloquea la respuesta)
        supabase.rpc('increment_usage', { p_user_id: userId, p_month: month })
            .then(({ error }) => { if (error) console.error('[usage rpc]', error.message); });

        res.json({ text });

    } catch (err) {
        console.error('[/api/chat]', err.message);
        if (err.status === 429) {
            res.status(429).json({ error: 'El servicio de IA está ocupado. Intenta en unos segundos.' });
        } else if (err.status === 401) {
            res.status(500).json({ error: 'API key de Claude inválida. Contacta al soporte.' });
        } else {
            res.status(500).json({ error: 'Error al procesar tu mensaje. Intenta de nuevo.' });
        }
    }
});

// Crear sesión de pago en Stripe
app.post('/api/stripe/create-checkout', requireAuth, async (req, res) => {
    if (!stripe) {
        return res.status(503).json({ error: 'Pagos no configurados en este servidor' });
    }
    try {
        const userId = req.user.id;
        const email  = req.user.email;

        // Buscar o crear customer en Stripe
        const { sub } = await getUserPlan(userId);
        let customerId = sub?.stripe_customer_id;

        if (!customerId) {
            const customer = await stripe.customers.create({
                email,
                metadata: { supabase_user_id: userId }
            });
            customerId = customer.id;

            // Guardar el customer_id antes del checkout
            await supabase.from('subscriptions').upsert({
                user_id:            userId,
                stripe_customer_id: customerId,
                plan:               'free',
                status:             'active',
                updated_at:         new Date().toISOString()
            }, { onConflict: 'user_id' });
        }

        const session = await stripe.checkout.sessions.create({
            customer:            customerId,
            mode:                'subscription',
            allow_promotion_codes: true,
            line_items: [{
                price:    process.env.STRIPE_PRO_PRICE_ID,
                quantity: 1
            }],
            success_url: `${APP_URL}/?upgraded=true`,
            cancel_url:  `${APP_URL}/pricing.html?cancelled=true`,
            metadata:    { user_id: userId }
        });

        res.json({ url: session.url });

    } catch (err) {
        console.error('[/api/stripe/create-checkout]', err.message);
        res.status(500).json({ error: 'Error al crear sesión de pago' });
    }
});

// Portal de cliente Stripe (gestionar/cancelar suscripción)
app.post('/api/stripe/portal', requireAuth, async (req, res) => {
    if (!stripe) {
        return res.status(503).json({ error: 'Pagos no configurados' });
    }
    try {
        const { sub } = await getUserPlan(req.user.id);
        if (!sub?.stripe_customer_id) {
            return res.status(400).json({ error: 'No tienes una suscripción activa' });
        }

        const session = await stripe.billingPortal.sessions.create({
            customer:   sub.stripe_customer_id,
            return_url: `${APP_URL}/`
        });

        res.json({ url: session.url });
    } catch (err) {
        console.error('[/api/stripe/portal]', err.message);
        res.status(500).json({ error: 'Error al abrir el portal de facturación' });
    }
});

// ═══════════════════════════════════════════════════════════════
// STRIPE WEBHOOK
// ═══════════════════════════════════════════════════════════════
async function handleStripeWebhook(req, res) {
    if (!stripe) return res.status(503).send('Stripe not configured');

    const sig = req.headers['stripe-signature'];
    let event;

    try {
        event = stripe.webhooks.constructEvent(
            req.body,
            sig,
            process.env.STRIPE_WEBHOOK_SECRET
        );
    } catch (err) {
        console.error('[webhook] Signature error:', err.message);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    try {
        switch (event.type) {

            case 'checkout.session.completed': {
                const session = event.data.object;
                const userId  = session.metadata?.user_id;
                if (!userId || !session.subscription) break;

                const stripeSub = await stripe.subscriptions.retrieve(session.subscription);

                await supabase.from('subscriptions').upsert({
                    user_id:                userId,
                    stripe_customer_id:     String(session.customer),
                    stripe_subscription_id: String(session.subscription),
                    plan:                   'pro',
                    status:                 'active',
                    current_period_end:     new Date(stripeSub.current_period_end * 1000).toISOString(),
                    updated_at:             new Date().toISOString()
                }, { onConflict: 'user_id' });

                console.log(`[webhook] ✓ User ${userId} → Pro`);
                break;
            }

            case 'customer.subscription.updated': {
                const sub = event.data.object;
                const isActive = ['active', 'trialing'].includes(sub.status);

                await supabase.from('subscriptions')
                    .update({
                        plan:               isActive ? 'pro' : 'free',
                        status:             isActive ? 'active' : 'cancelled',
                        current_period_end: new Date(sub.current_period_end * 1000).toISOString(),
                        updated_at:         new Date().toISOString()
                    })
                    .eq('stripe_subscription_id', sub.id);

                console.log(`[webhook] Subscription ${sub.id} → ${sub.status}`);
                break;
            }

            case 'customer.subscription.deleted': {
                const sub = event.data.object;
                await supabase.from('subscriptions')
                    .update({ plan: 'free', status: 'cancelled', updated_at: new Date().toISOString() })
                    .eq('stripe_subscription_id', sub.id);

                console.log(`[webhook] Subscription ${sub.id} cancelled → free`);
                break;
            }

            case 'invoice.payment_failed': {
                const invoice = event.data.object;
                await supabase.from('subscriptions')
                    .update({ status: 'past_due', updated_at: new Date().toISOString() })
                    .eq('stripe_subscription_id', invoice.subscription);

                console.log(`[webhook] Payment failed for subscription ${invoice.subscription}`);
                break;
            }
        }

        res.json({ received: true });

    } catch (err) {
        console.error('[webhook] Handler error:', err.message);
        res.status(500).json({ error: 'Error procesando webhook' });
    }
}

// ═══════════════════════════════════════════════════════════════
// CATCH-ALL (SPA)
// ═══════════════════════════════════════════════════════════════
app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
        return res.status(404).json({ error: 'Ruta no encontrada' });
    }
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ═══════════════════════════════════════════════════════════════
// START
// ═══════════════════════════════════════════════════════════════
app.listen(PORT, () => {
    console.log('\n┌─────────────────────────────────────────┐');
    console.log(`│  🚀  TaskAI → http://localhost:${PORT}       │`);
    console.log('├─────────────────────────────────────────┤');
    console.log(`│  Claude    ${process.env.ANTHROPIC_API_KEY    ? '✓ OK' : '✗ FALTA ANTHROPIC_API_KEY'}           │`);
    console.log(`│  Supabase  ${process.env.SUPABASE_URL         ? '✓ OK' : '✗ FALTA SUPABASE_URL     '}           │`);
    console.log(`│  Stripe    ${process.env.STRIPE_SECRET_KEY    ? '✓ OK' : '✗ FALTA STRIPE_SECRET_KEY'}           │`);
    console.log('└─────────────────────────────────────────┘\n');
});
