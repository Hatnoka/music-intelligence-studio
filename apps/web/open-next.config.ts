import { defineCloudflareConfig } from '@opennextjs/cloudflare';

/**
 * OpenNext Cloudflare configuration for the MIS Public Demo preview.
 * Intentionally uses zero R2/KV/D1 bindings — all demo persistence lives strictly in the browser.
 */
export default defineCloudflareConfig({});
