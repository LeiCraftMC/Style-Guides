import type { CronJob as BunCronJob } from "bun";
import { Housekeeping } from "./housekeeping";
import { Logger } from "./logger";

class CronJob {
	private _job: BunCronJob | null = null;

	/**
	 * @param options.timezone IANA time zone the expression is read in (e.g. "Europe/Berlin").
	 * Defaults to the server's local time zone.
	 */
	constructor(
		private readonly cronExpression: string,
		private readonly callback: () => Promise<void> | void,
		private readonly options: { timezone?: string } = {},
	) {}

	start() {
		// A rejected Bun.cron callback ends the process, so a failing run is logged instead.
		this._job = Bun.cron(
			this.cronExpression,
			async () => {
				try {
					await this.callback();
				} catch (err) {
					Logger.error(`Cron job "${this.cronExpression}" failed:`, err);
				}
			},
			this.options.timezone ? { tz: this.options.timezone } : undefined,
		);
	}

	async stop() {
		if (this._job) {
			await this._job.stop();
		}
	}
}

export class CronJobHandler {
	private static jobs: CronJob[] = [];
	private static initialized: boolean = false;

	static async init() {
		if (this.initialized) return;
		this.initialized = true;

		this.jobs.push(
			// Nightly at 03:30: delete expired sessions and password-reset links. Add your own jobs
			// here; pass `{ timezone: "Europe/Berlin" }` as a third argument to pin one to a zone.
			new CronJob("30 3 * * *", () => {
				Housekeeping.run();
			}),
		);
	}

	static async startAll() {
		if (!this.initialized) {
			await this.init();
		}
		for (const job of this.jobs) {
			job.start();
		}
	}

	static async stopAll() {
		for (const job of this.jobs) {
			await job.stop();
		}
	}
}
