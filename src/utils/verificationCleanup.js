'use strict';

module.exports = {
    timer: null,

    start(bot) {
        if (this.timer || !bot?.verificationService) return;
        const run = async () => {
            try {
                const count = await bot.verificationService.cleanupExpired();
                if (count) bot.logger?.info?.(`[VerificationCleanup] Expired ${count} verification session(s)`);
            } catch (error) {
                bot.logger?.error?.(`[VerificationCleanup] ${error.message}`);
            }
        };
        void run();
        this.timer = setInterval(run, 60 * 1000);
        this.timer.unref?.();
        bot.logger?.info?.('[VerificationCleanup] Started');
    },

    stop(bot) {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        bot?.logger?.info?.('[VerificationCleanup] Stopped');
    }
};
