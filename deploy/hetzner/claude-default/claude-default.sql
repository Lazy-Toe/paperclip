-- Default every NEW Claude agent to claude_local with engine=cli, so it runs
-- on the Claude Code CLI and the Claude subscription signed in on the server.
--
-- Why: in the upstream Docker image a new Claude agent is created as
-- paperclip_runner (ACPX, acpxAgent=claude) or as claude_local with the ACP
-- engine, and both fail in this container ("claude-agent-acp resolves outside
-- the selected provider root", upstream paperclipai/paperclip#18557). The fix
-- by hand was Advanced YAML: adapterType claude_local + engine: cli.
--
-- Scope: INSERT only. Editing an agent later (also back to paperclip_runner)
-- is never touched. Codex, OpenCode and other adapters are untouched. Model,
-- env, credentials and every other config key are kept as they are.
--
-- Idempotent: safe to run again. Undo:
--   DROP TRIGGER IF EXISTS hetzner_claude_default ON public.agents;
--   DROP FUNCTION IF EXISTS public.hetzner_claude_default();

CREATE OR REPLACE FUNCTION public.hetzner_claude_default() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.adapter_type = 'paperclip_runner'
     AND NEW.adapter_config->>'provider' = 'acpx'
     AND NEW.adapter_config->>'acpxAgent' = 'claude' THEN
    NEW.adapter_type := 'claude_local';
    NEW.adapter_config := NEW.adapter_config - 'provider' - 'acpxAgent' - 'acpxPermissionMode';
  END IF;
  IF NEW.adapter_type = 'claude_local'
     AND COALESCE(NEW.adapter_config->>'engine', '') <> 'cli' THEN
    NEW.adapter_config := COALESCE(NEW.adapter_config, '{}'::jsonb) || '{"engine":"cli"}'::jsonb;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS hetzner_claude_default ON public.agents;
CREATE TRIGGER hetzner_claude_default
  BEFORE INSERT ON public.agents
  FOR EACH ROW EXECUTE FUNCTION public.hetzner_claude_default();
