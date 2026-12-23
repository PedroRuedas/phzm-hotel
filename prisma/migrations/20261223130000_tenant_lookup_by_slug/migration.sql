-- Resolve id e status do hotel para a autorização, sem abrir contexto de tenant.
-- Reutiliza a policy owner_slug_lookup da tabela tenant.
CREATE FUNCTION public.tenant_lookup_by_slug(p_slug text)
RETURNS TABLE (id uuid, status public.tenant_status)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT t.id, t.status FROM public.tenant t WHERE t.slug = p_slug
$$;

REVOKE ALL ON FUNCTION public.tenant_lookup_by_slug(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tenant_lookup_by_slug(text) TO phzm_app;
