import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig({
	test: {
		poolOptions: {
			workers: {
				wrangler: { configPath: "./wrangler.jsonc" },
				remoteBindings: false,
				miniflare: {
					d1Databases: { tempmail_db: "tempmail-db" },
				},
			},
		},
	},
});
