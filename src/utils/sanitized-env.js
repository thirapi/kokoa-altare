// Variabel env yang TIDAK boleh diwariskan ke perintah shell buatan model
// (mis. `env`, `printenv`, `cat /proc/self/environ`) — mencegah kebocoran secret.
const SECRET_ENV_PATTERN = /(^|_)(TOKEN|SECRET|KEYS?|PASSWORD|PAT|CREDENTIALS?)(_|$)/i;

export function sanitizedChildEnv(source = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(source)) {
    if (!SECRET_ENV_PATTERN.test(k)) out[k] = v;
  }
  return out;
}
