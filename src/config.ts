export interface Config {
  photonProjectId: string;
  photonApiKey: string;
  photonApiUrl: string;
  capyApiKey: string;
  capyApiUrl: string;
  captain: string;
  allowedUsers: Set<string> | undefined;
  welcomeCard: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  return {
    photonProjectId: required("PHOTON_PROJECT_ID"),
    photonApiKey: required("PHOTON_API_KEY"),
    photonApiUrl: env.PHOTON_API_URL?.trim() || "https://api.photon.codes",
    capyApiKey: required("CAPY_API_KEY"),
    capyApiUrl: env.CAPY_API_URL?.trim() || "https://api.capy.ai/api/v1",
    captain: required("CAPY_CAPTAIN"),
    allowedUsers: parseAllowedUsers(env.ALLOWED_USERS),
    welcomeCard: env.WELCOME_CARD?.trim().toLowerCase() !== "false",
  };
}

/** Undefined means anyone who can reach the line may write. */
export function parseAllowedUsers(value = ""): Set<string> | undefined {
  const handles = value.split(",").map(normalizeHandle).filter(Boolean);
  return handles.length === 0 || handles.includes("*") ? undefined : new Set(handles);
}

/** "+1 (555) 123-4567" becomes "+15551234567". Emails are lowercased. */
export function normalizeHandle(handle: string): string {
  const value = handle.trim().toLowerCase();
  return /^[\d\s().+-]+$/.test(value) ? value.replace(/[^\d+]/g, "") : value;
}
