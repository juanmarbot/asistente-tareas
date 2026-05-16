-- ═══════════════════════════════════════════════════════════════
-- TaskAI — Supabase Schema
-- Ejecuta este script en el SQL Editor de tu proyecto Supabase
-- ═══════════════════════════════════════════════════════════════

-- ─── Tabla de uso mensual ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS usage (
    id            UUID    DEFAULT gen_random_uuid() PRIMARY KEY,
    user_id       UUID    NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    month         CHAR(7) NOT NULL,          -- formato: YYYY-MM
    message_count INTEGER NOT NULL DEFAULT 0,
    created_at    TIMESTAMPTZ DEFAULT NOW(),
    updated_at    TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (user_id, month)
);

-- ─── Tabla de suscripciones ─────────────────────────────────────
CREATE TABLE IF NOT EXISTS subscriptions (
    id                      UUID         DEFAULT gen_random_uuid() PRIMARY KEY,
    user_id                 UUID         NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE UNIQUE,
    stripe_customer_id      VARCHAR(255) UNIQUE,
    stripe_subscription_id  VARCHAR(255) UNIQUE,
    plan                    VARCHAR(50)  NOT NULL DEFAULT 'free',   -- 'free' | 'pro'
    status                  VARCHAR(50)  NOT NULL DEFAULT 'active', -- 'active' | 'cancelled' | 'past_due'
    current_period_end      TIMESTAMPTZ,
    created_at              TIMESTAMPTZ DEFAULT NOW(),
    updated_at              TIMESTAMPTZ DEFAULT NOW()
);

-- ─── Row Level Security ─────────────────────────────────────────
ALTER TABLE usage         ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;

-- Los usuarios sólo pueden ver sus propios datos
CREATE POLICY "usage_self"         ON usage         FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "subscriptions_self" ON subscriptions FOR SELECT USING (auth.uid() = user_id);
-- El service_role key bypasea RLS automáticamente (no necesita políticas extra)

-- ─── Función atómica para incrementar uso ───────────────────────
-- Evita race conditions al incrementar el contador
CREATE OR REPLACE FUNCTION increment_usage(p_user_id UUID, p_month CHAR(7))
RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    INSERT INTO usage (user_id, month, message_count)
    VALUES (p_user_id, p_month, 1)
    ON CONFLICT (user_id, month)
    DO UPDATE SET
        message_count = usage.message_count + 1,
        updated_at    = NOW();
END;
$$;

-- ─── Índices para consultas rápidas ─────────────────────────────
CREATE INDEX IF NOT EXISTS idx_usage_user_month ON usage (user_id, month);
CREATE INDEX IF NOT EXISTS idx_sub_customer     ON subscriptions (stripe_customer_id);
CREATE INDEX IF NOT EXISTS idx_sub_subscription ON subscriptions (stripe_subscription_id);
