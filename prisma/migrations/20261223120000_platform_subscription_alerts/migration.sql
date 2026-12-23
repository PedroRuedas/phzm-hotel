-- Leitura dos alertas de assinatura pelo dono da migration, com RLS forçada.
-- A aplicação continua limitada ao tenant da transação nas consultas diretas.
CREATE POLICY owner_subscription_alerts ON public.audit_log FOR SELECT TO CURRENT_USER
  USING (
    action IN ('subscription.late_payment', 'subscription.amount_mismatch', 'subscription.reference_mismatch')
    AND metadata->>'alert' = 'true'
  );

-- Preserva a função anterior durante o deploy e acrescenta somente dados operacionais.
CREATE FUNCTION public.platform_subscription_overview_v2()
RETURNS TABLE (
  tenant_id uuid,
  slug text,
  name text,
  timezone text,
  status tenant_status,
  trial_ends_at timestamptz,
  current_period_end timestamptz,
  plan plan_key,
  founder_discount boolean,
  active_rooms int,
  pending_amount int,
  pending_created_at timestamptz,
  alert_count int,
  last_alert_action text,
  last_alert_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT o.tenant_id, o.slug, o.name, t.timezone, o.status, o.trial_ends_at,
         o.current_period_end, o.plan, o.founder_discount, o.active_rooms,
         o.pending_amount, o.pending_created_at,
         COALESCE(a.alert_count, 0), a.action, a.created_at
    FROM public.platform_subscription_overview() o
    JOIN public.tenant t ON t.id = o.tenant_id
    LEFT JOIN LATERAL (
      SELECT count(*) OVER ()::int AS alert_count, l.action, l.created_at
        FROM public.audit_log l
       WHERE l.tenant_id = o.tenant_id
         AND l.action IN ('subscription.late_payment', 'subscription.amount_mismatch', 'subscription.reference_mismatch')
         AND l.metadata->>'alert' = 'true'
         AND l.created_at >= CURRENT_TIMESTAMP - INTERVAL '30 days'
       ORDER BY l.created_at DESC, l.id DESC
       LIMIT 1
    ) a ON true
   ORDER BY o.name
$$;

REVOKE ALL ON FUNCTION public.platform_subscription_overview_v2() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_subscription_overview_v2() TO phzm_app;
