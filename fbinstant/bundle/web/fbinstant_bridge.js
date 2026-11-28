(function (global) {
    "use strict";
    if (global.FBInstantBridge) return;

    const config = global.FBInstantConfig || {};
    const SDK_URL = "https://connect.facebook.net/en_US/fbinstant.8.0.js";
    const SIGNATURE_TIMEOUT_MS = 10000;
    const TIMEOUT_MS = 30000;
    // invite_friend waits for the player in Facebook dialogs; keep below the Lua timeout the game passes.
    const INVITE_TIMEOUT_MS = 295000;
    // Longest wait for FBInstantConfig.renderImage to draw a share/invite image.
    const IMAGE_TIMEOUT_MS = 10000;
    const MAX_IMAGE_LENGTH = 4000000;
    const MAX_TEXT_LENGTH = 300;
    const MAX_CTA_LENGTH = 40;
    const RESULT_TTL_MS = 60000;
    const MAX_REQUESTS = 32;
    const LOG_LIMIT = 100;
    // Ad schedule: defaults here, each game may set its own in FBInstantConfig.ads (README: "Lịch quảng cáo").
    const AD_DEFAULTS = {
        // start_ad_flow loads each kind this long after it is called. A kind left out is not loaded automatically.
        initialDelayMs: {banner: 1000, interstitial: 2000, rewarded: 3000},
        // After an interstitial the next one loads at once, but it cannot be shown until this long has passed.
        interstitialGapMs: 45000,
        // Any rewarded attempt blocks interstitials for this long.
        interstitialAfterRewardedMs: 20000,
        // Wait before loading again after a failed show or a temporary load error.
        retryMs: 45000
    };
    const adConfig = config.ads || {};
    const delaySetting = (value, fallback) => Number.isFinite(value) && value >= 0 ? value : fallback;
    const INITIAL_AD_DELAY_MS = {};
    for (const [kind, delay] of Object.entries(adConfig.initialDelayMs || AD_DEFAULTS.initialDelayMs)) {
        if (["banner", "interstitial", "rewarded"].includes(kind) && Number.isFinite(delay) && delay >= 0) {
            INITIAL_AD_DELAY_MS[kind] = delay;
        }
    }
    const INTERSTITIAL_SHOW_GAP_MS = delaySetting(adConfig.interstitialGapMs, AD_DEFAULTS.interstitialGapMs);
    const INTERSTITIAL_AFTER_REWARDED_MS = delaySetting(adConfig.interstitialAfterRewardedMs,
        AD_DEFAULTS.interstitialAfterRewardedMs);
    const AD_RETRY_MS = delaySetting(adConfig.retryMs, AD_DEFAULTS.retryMs);
    // Startup failure panel; FBInstantConfig.failureText replaces it ({code} = error code).
    const FAILURE_TEXT = {
        message: "Facebook Instant Games could not start ({code}). Reload to try again. "
            + "Console: FBInstantBridge.exportLogs()",
        retry: "Reload"
    };
    const RETRYABLE_AD_ERRORS = new Set(["AD_BUSY", "ADS_NO_FILL", "ADS_FREQUENT_LOAD",
        "ADS_TOO_MANY_INSTANCES", "RATE_LIMITED", "NETWORK_FAILURE", "NETWORK_ERROR", "INTERNAL_ERROR"]);
    const requests = new Map();
    const ads = new Map();
    const preloading = new Set();
    const scheduledAdLoads = new Set();
    const logs = [];
    let state = config.enabled === true ? "pending" : "browser";
    let initialization;
    let starting;
    let supported = new Set();
    let adFlowStarted = false;
    let showingAd;
    let sharing = false;
    let interstitialBlockedUntil = 0;
    let bannerBusy = false;
    let bannerVisible = false;
    let activeOperations = 0;
    let sdkVersion;
    let rewardSequence = 0;
    const rewardSession = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);

    const logFields = new Set(["request_id", "operation", "code", "state", "environment",
        "sdk_version", "duration_ms", "progress", "count"]);
    const cleanLabel = value => String(value || "unknown").replace(/[^a-zA-Z0-9_.:-]/g, "_").slice(0, 80);
    const error = code => Object.assign(new Error("Facebook operation failed. See error code."), {code});
    const errorCode = value => /^[A-Z][A-Z0-9_]{0,63}$/.test(value && value.code) ? value.code : "SDK_ERROR";

    // Whitelist metadata; never serialize SDK errors, request payloads or player data.
    function log(input, event, details) {
        if (typeof input === "object" && input) {
            details = input.details;
            event = input.event;
            input = input.level;
        }
        const entry = {time: new Date().toISOString(), level: ["warn", "error"].includes(input) ? input : "info",
            event: cleanLabel(event), state};
        for (const [key, value] of Object.entries(details || {})) {
            if (logFields.has(key)) entry[key] = typeof value === "number" ? value : cleanLabel(value);
        }
        const line = "[FBInstant] " + JSON.stringify(entry);
        logs.push(line);
        if (logs.length > LOG_LIMIT) logs.shift();
        if (config.logEnabled !== false) global.console[entry.level](line);
        return {ok: true};
    }

    // Page hooks (FBInstantConfig.onStarted, onAdShown): a failing hook is logged and never stops the module.
    function notify(name, value) {
        const hook = config[name];
        if (typeof hook !== "function") return;
        const failed = cause => log("warn", "hook_failed", {operation: name, code: errorCode(cause)});
        try {
            Promise.resolve(hook(value)).catch(failed);
        } catch (cause) {
            failed(cause);
        }
    }

    function timeout(promise, duration = TIMEOUT_MS) {
        return new Promise((resolve, reject) => {
            const timer = global.setTimeout(() => reject(error("TIMEOUT")), duration);
            Promise.resolve(promise).then(resolve, reject).finally(() => global.clearTimeout(timer));
        });
    }

    function resolveMethod(path) {
        const names = path.split(".");
        let target = global.FBInstant;
        for (const name of names.slice(0, -1)) target = target && target[name];
        const method = target && target[names[names.length - 1]];
        return typeof method === "function" ? method.bind(target) : null;
    }

    function call(path, ...args) {
        const method = resolveMethod(path);
        if (!method || !supported.has(path)) throw error("UNSUPPORTED_API");
        return method(...args);
    }

    function loadSdk() {
        if (global.FBInstant) return Promise.resolve();
        return new Promise((resolve, reject) => {
            const script = global.document.createElement("script");
            script.src = SDK_URL;
            script.async = true;
            script.onload = () => global.FBInstant ? resolve() : reject(error("SDK_UNAVAILABLE"));
            script.onerror = () => reject(error("SDK_UNAVAILABLE"));
            global.document.head.appendChild(script);
        });
    }

    function boot() {
        if (initialization) return initialization;
        if (!config.enabled) return Promise.resolve();
        state = "initializing";
        log("info", "initialize_begin");
        initialization = timeout((async () => {
            await loadSdk();
            if (state !== "initializing") throw error("INITIALIZATION_FAILED");
            if (!resolveMethod("initializeAsync")) throw error("SDK_UNAVAILABLE");
            await global.FBInstant.initializeAsync();
            if (state !== "initializing") throw error("INITIALIZATION_FAILED");
            sdkVersion = global.FBInstant.getSDKVersion();
            if (!/^8\.0(?:\.|$)/.test(sdkVersion)) throw error("SDK_VERSION_MISMATCH");
            const apis = global.FBInstant.getSupportedAPIs();
            if (!Array.isArray(apis)) throw error("INVALID_SDK_RESPONSE");
            supported = new Set(apis);
            state = "initialized";
            log("info", "initialize_ok", {sdk_version: sdkVersion, count: supported.size});
        })()).catch(cause => {
            state = "failed";
            log("error", "initialize_failed", {code: errorCode(cause)});
            throw cause;
        });
        return initialization;
    }

    function progress(value) {
        if (!config.enabled || state !== "initialized" || !Number.isFinite(value)) return;
        try {
            global.FBInstant.setLoadingProgress(Math.max(0, Math.min(100, Math.floor(value))));
        } catch (cause) {
            log("warn", "progress_failed", {code: errorCode(cause)});
        }
    }

    async function playerCredentials() {
        // An empty payload makes SDK 8.0 request a signature instead of reusing its startup preload.
        const signed = await call("player.getSignedPlayerInfoAsync", "");
        const playerId = signed?.getPlayerID?.();
        const signature = signed?.getSignature?.();
        if (typeof playerId !== "string" || !playerId || typeof signature !== "string" || !signature) {
            throw error("INVALID_SIGNED_PLAYER_INFO");
        }
        return {playerId, signature};
    }

    async function getGamePlayerId() {
        const valid = id => typeof id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(id);
        try {
            // The SDK may expose getID even when the support list captured at boot omits it.
            const id = resolveMethod("player.getID")?.();
            if (valid(id)) return id;
        } catch (cause) {
            log("warn", "facebook_player_id_unavailable", {code: errorCode(cause)});
        }
        const {playerId} = await timeout(playerCredentials(), SIGNATURE_TIMEOUT_MS);
        if (!valid(playerId)) throw error("INVALID_FACEBOOK_PLAYER_ID");
        return playerId;
    }

    function start() {
        if (starting) return starting;
        starting = (async () => {
            await boot();
            if (state !== "initialized") throw error("NOT_INITIALIZED");
            // Lua requests start only after the bootstrap scene has initialized.
            progress(100);
            state = "starting";
            log("info", "start_begin");
            await timeout(global.FBInstant.startGameAsync());
            state = "playing";
            log("info", "start_ok");
            const result = {environment: "facebook", sdk_version: sdkVersion};
            try {
                result.player_id = await getGamePlayerId();
            } catch (cause) {
                log("warn", "facebook_player_id_unavailable", {code: errorCode(cause)});
            }
            try {
                const readEntryData = resolveMethod("getEntryPointData");
                if (readEntryData) {
                    const entry = readEntryData();
                    result.entry_point_known = true;
                    const acquisition = {
                        campaign_id: entry?.fb_instant_game_campaign_id,
                        adset_id: entry?.fb_instant_game_adset_id,
                        ad_id: entry?.fb_instant_game_ad_id
                    };
                    for (const [field, value] of Object.entries(acquisition)) {
                        if (typeof value !== "string" || !/^[0-9]{1,24}$/.test(value)) delete acquisition[field];
                    }
                    if (Object.keys(acquisition).length) result.acquisition = acquisition;
                }
            } catch (cause) {
                log("warn", "entry_point_data_unavailable", {code: errorCode(cause)});
            }
            notify("onStarted", Object.assign({}, result));
            return result;
        })().catch(cause => {
            state = "failed";
            log("error", "start_failed", {code: errorCode(cause)});
            showFailure(cause);
            throw cause;
        });
        return starting;
    }

    function status() {
        return {environment: !config.enabled ? "browser" : state === "playing" ? "facebook" : "facebook_pending",
            state, sdk_version: sdkVersion, banner_visible: bannerVisible};
    }

    function placement(kind) {
        if (!["interstitial", "rewarded", "banner"].includes(kind)) throw error("INVALID_AD_KIND");
        const id = (config.placements || {})[kind];
        if (typeof id !== "string" || !/^[0-9]+_[0-9]+$/.test(id)) throw error("PLACEMENT_NOT_CONFIGURED");
        return id;
    }

    async function preloadAd(kind) {
        if (kind === "banner") throw error("INVALID_AD_KIND");
        const id = placement(kind);
        if (ads.has(kind)) return {available: true};
        if (scheduledAdLoads.has(kind)) throw error("AD_LOAD_SCHEDULED");
        if (showingAd === kind) throw error("UI_BUSY");
        if (preloading.has(kind)) throw error("AD_BUSY");
        preloading.add(kind);
        try {
            const ad = await call(kind === "rewarded" ? "getRewardedVideoAsync" : "getInterstitialAdAsync", id);
            if (!ad || typeof ad.loadAsync !== "function" || typeof ad.showAsync !== "function") {
                throw error("INVALID_SDK_RESPONSE");
            }
            await ad.loadAsync();
            ads.set(kind, ad);
            return {available: true};
        } finally {
            preloading.delete(kind);
        }
    }

    function interstitialBlocked(kind) {
        return kind === "interstitial" && Date.now() < interstitialBlockedUntil;
    }

    async function showAd(kind) {
        if (kind === "banner") throw error("INVALID_AD_KIND");
        if (kind === "rewarded") {
            interstitialBlockedUntil = Math.max(interstitialBlockedUntil, Date.now() + INTERSTITIAL_AFTER_REWARDED_MS);
        }
        placement(kind);
        if (showingAd || sharing) throw error("UI_BUSY");
        if (interstitialBlocked(kind)) return {shown: false};
        const ad = ads.get(kind);
        if (!ad) throw error("ADS_NOT_LOADED");
        ads.delete(kind);
        showingAd = kind;
        let completed = false;
        try {
            await ad.showAsync();
            completed = true;
            notify("onAdShown", kind);
            // Meta's v8 AdInstance.ShowAsync confirms completion on resolve; closing early rejects.
            return {shown: true, reward_confirmed: kind === "rewarded",
                reward_id: kind === "rewarded" ? rewardSession + ":" + (++rewardSequence) : null};
        } catch (cause) {
            // A rewarded video closed early was still shown.
            if (kind === "rewarded" && errorCode(cause) === "USER_INPUT") notify("onAdShown", kind);
            throw cause;
        } finally {
            // A caller timeout cannot dismiss the platform UI or unlock a pending ad.
            // Block the next interstitial for a while; a longer block that is already running is kept.
            const gap = kind === "rewarded" ? INTERSTITIAL_AFTER_REWARDED_MS : INTERSTITIAL_SHOW_GAP_MS;
            interstitialBlockedUntil = Math.max(interstitialBlockedUntil, Date.now() + gap);
            showingAd = undefined;
            // After a shown ad, load the next one at once; after a failed show, retry later.
            if (adFlowStarted) scheduleAdLoad(kind, completed ? 0 : AD_RETRY_MS);
        }
    }

    function scheduleAdLoad(kind, delay) {
        if (scheduledAdLoads.has(kind)) return;
        scheduledAdLoads.add(kind);
        global.setTimeout(async () => {
            scheduledAdLoads.delete(kind);
            const operation = kind + "_load";
            log("info", "ad_load_begin", {operation});
            try {
                if (kind === "banner") await banner(true, () => true);
                else await preloadAd(kind);
                log("info", "ad_load_ok", {operation});
            } catch (cause) {
                const code = errorCode(cause);
                log("warn", "ad_load_failed", {operation, code});
                if (RETRYABLE_AD_ERRORS.has(code)) scheduleAdLoad(kind, AD_RETRY_MS);
            }
        }, delay);
    }

    function startAdFlow() {
        if (adFlowStarted) return {};
        adFlowStarted = true;
        for (const [kind, delay] of Object.entries(INITIAL_AD_DELAY_MS)) {
            scheduleAdLoad(kind, delay);
        }
        return {};
    }

    async function banner(show, active) {
        if (bannerBusy) throw error("AD_BUSY");
        if (show && bannerVisible) return {visible: true};
        if (!show && !bannerVisible) return {visible: false};
        const id = show ? placement("banner") : null;
        bannerBusy = true;
        try {
            // SDK default placement is bottom; reserving gameplay space is the caller's responsibility.
            if (show) {
                // Check cleanup support before a show that may outlive its owner.
                if (!supported.has("hideBannerAdAsync") || !resolveMethod("hideBannerAdAsync")) throw error("UNSUPPORTED_API");
                await call("loadBannerAdAsync", id);
                notify("onAdShown", "banner");
            } else await call("hideBannerAdAsync");
            bannerVisible = show;
            if (show && !active()) {
                try {
                    await call("hideBannerAdAsync");
                    bannerVisible = false;
                } catch (cause) {
                    log("warn", "banner_cleanup_failed", {code: errorCode(cause)});
                    throw cause;
                }
            }
            return {visible: bannerVisible};
        } finally {
            bannerBusy = false;
        }
    }

    const isPng = value => typeof value === "string" && value.startsWith("data:image/png;base64,")
        && value.length <= MAX_IMAGE_LENGTH;
    const validText = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max;

    // The share/invite image: a PNG data URL, or a description (a table from Lua) that the page draws
    // with FBInstantConfig.renderImage, which returns a PNG data URL or a promise of one.
    async function resolveImage(image) {
        if (typeof image === "string") {
            if (!isPng(image)) throw error("INVALID_ARGUMENT");
            return image;
        }
        if (typeof config.renderImage !== "function") throw error("IMAGE_RENDERER_MISSING");
        const rendered = await timeout(Promise.resolve().then(() => config.renderImage(image)), IMAGE_TIMEOUT_MS);
        if (!isPng(rendered)) throw error("IMAGE_RENDER_FAILED");
        return rendered;
    }

    const validImage = image => typeof image === "string"
        || (!!image && typeof image === "object" && !Array.isArray(image));

    async function share({text, image}, active) {
        if (!validText(text, MAX_TEXT_LENGTH) || !validImage(image)) throw error("INVALID_ARGUMENT");
        if (!supported.has("shareAsync") || !resolveMethod("shareAsync")) throw error("UNSUPPORTED_API");
        if (sharing || showingAd) throw error("UI_BUSY");
        sharing = true;
        try {
            const picture = await resolveImage(image);
            if (!active()) throw error("CANCELLED");
            try {
                await call("shareAsync", {intent: "SHARE", image: picture, text});
            } catch (cause) {
                // Closing the dialog is not an error.
                if (errorCode(cause) !== "USER_INPUT" && cause?.name !== "AbortError") throw cause;
            }
            return {};
        } finally {
            sharing = false;
        }
    }

    // Enter a context with a friend. Declining (USER_INPUT) returns false; other failures throw.
    async function enterContext(method, ...args) {
        try {
            await call(method, ...args);
            return true;
        } catch (cause) {
            const code = errorCode(cause);
            if (code === "SAME_CONTEXT") return true;
            if (code === "USER_INPUT") return false;
            throw cause;
        }
    }

    // template: a custom_update_templates name of the game's fbapp-config.json.
    async function inviteFriend({text, cta, template, image}, active) {
        if (!validText(text, MAX_TEXT_LENGTH) || !validText(cta, MAX_CTA_LENGTH) || !validImage(image)
            || typeof template !== "string" || !/^[A-Za-z0-9_]{1,64}$/.test(template)) {
            throw error("INVALID_ARGUMENT");
        }
        if (!supported.has("updateAsync") || !resolveMethod("updateAsync")) throw error("UNSUPPORTED_API");
        if (sharing || showingAd) throw error("UI_BUSY");
        sharing = true;
        try {
            const picture = await resolveImage(image);
            if (!active()) throw error("CANCELLED");

            // 1. Offer one random friend who already plays (Facebook shows a Play/Cancel dialog).
            let friendIds = [];
            if (supported.has("player.getConnectedPlayersAsync")) {
                try {
                    const players = await call("player.getConnectedPlayersAsync");
                    friendIds = (players || []).map(player => player.getID()).filter(id => typeof id === "string" && id);
                } catch (cause) {
                    log("warn", "connected_players_failed", {code: errorCode(cause)});
                }
            }
            let entered = false;
            if (friendIds.length && supported.has("context.createAsync")) {
                const friendId = friendIds[Math.floor(Math.random() * friendIds.length)];
                entered = await enterContext("context.createAsync", friendId);
            }
            // 2. Declined or no friend found: open the friend list. Cancelling it means play solo.
            if (!entered) {
                if (!active()) throw error("CANCELLED");
                entered = await enterContext("context.chooseAsync");
            }
            if (!entered) return {invited: false};
            if (!active()) throw error("CANCELLED");

            // 3. Send the image to the chosen friend in Messenger.
            await call("updateAsync", {action: "CUSTOM", template, cta, image: picture, text,
                strategy: "IMMEDIATE", notification: "PUSH"});
            return {invited: true};
        } finally {
            sharing = false;
        }
    }

    async function execute(operation, args, active) {
        if (!config.enabled) throw error("UNSUPPORTED_PLATFORM");
        if (operation === "start") return start();
        if (state !== "playing") throw error("NOT_STARTED");
        switch (operation) {
        case "player":
            return {id: await call("player.getID"), platform: await call("getPlatform"),
                sdk_version: sdkVersion, name: null, avatar_url: null,
                profile_error: "PROFILE_API_UNVERIFIED"};
        case "entry_point":
            return {name: await call("getEntryPointAsync"), data: await call("getEntryPointData"),
                context_id: await call("context.getID"), context_type: await call("context.getType")};
        case "load_data":
            if (!Array.isArray(args.keys) || !args.keys.length || args.keys.some(key => typeof key !== "string" || !key.length)) {
                throw error("INVALID_ARGUMENT");
            }
            return call("player.getDataAsync", args.keys);
        case "save_data":
            if (!args.data || Array.isArray(args.data) || typeof args.data !== "object") throw error("INVALID_ARGUMENT");
            // Verify both APIs before starting the write, so a missing flush cannot masquerade as a save.
            if (!supported.has("player.flushDataAsync") || !resolveMethod("player.flushDataAsync")) throw error("UNSUPPORTED_API");
            await call("player.setDataAsync", args.data);
            await call("player.flushDataAsync");
            return {saved: true};
        case "share":
            return share(args, active);
        case "invite_friend":
            return inviteFriend(args, active);
        case "preload_ad": return preloadAd(args.kind);
        case "start_ad_flow": return startAdFlow();
        // A natural break in the game: show the interstitial only if one is ready and allowed now.
        case "show_interstitial_if_ready":
            if (!adFlowStarted || showingAd || sharing || !ads.has("interstitial")) return {shown: false};
            return showAd("interstitial");
        case "ad_available":
            placement(args.kind);
            if (args.kind === "banner") return {available: supported.has("loadBannerAdAsync")
                && supported.has("hideBannerAdAsync") && !bannerBusy, visible: bannerVisible};
            return {available: ads.has(args.kind) && !showingAd && !sharing && !interstitialBlocked(args.kind)};
        case "show_ad": return showAd(args.kind);
        case "show_banner": return banner(true, active);
        case "hide_banner": return banner(false, active);
        default: throw error("UNKNOWN_OPERATION");
        }
    }

    function submit(request) {
        const {id, operation, args} = request || {};
        if (typeof id !== "string" || !/^\d+:\d+$/.test(id) || typeof operation !== "string"
            || !args || typeof args !== "object" || Array.isArray(args)) {
            return {ok: false, error: {code: "INVALID_ARGUMENT"}};
        }
        if (requests.has(id)) return {ok: false, error: {code: "DUPLICATE_REQUEST"}};
        if (requests.size >= MAX_REQUESTS || activeOperations >= MAX_REQUESTS) {
            return {ok: false, error: {code: "TOO_MANY_REQUESTS"}};
        }
        const record = {started: Date.now()};
        requests.set(id, record);
        activeOperations++;
        log("info", "request_begin", {request_id: id, operation});
        const finish = (ok, value) => {
            if (requests.get(id) !== record || record.result) return;
            global.clearTimeout(record.timer);
            record.result = ok ? {ok: true, data: value == null ? {} : value}
                : {ok: false, error: {code: errorCode(value), message: "Facebook operation failed. See error code."}};
            log(ok ? "info" : "error", "request_end", {request_id: id, operation,
                duration_ms: Date.now() - record.started, code: ok ? "OK" : errorCode(value)});
            record.expiry = global.setTimeout(() => requests.delete(id), RESULT_TTL_MS);
        };
        record.timer = global.setTimeout(() => finish(false, error("TIMEOUT")),
            operation === "invite_friend" ? INVITE_TIMEOUT_MS : TIMEOUT_MS * 2);
        Promise.resolve().then(() => {
            if (requests.get(id) !== record) throw error("CANCELLED");
            return execute(operation, args, () => requests.get(id) === record && !record.result);
        }).then(value => finish(true, value), cause => finish(false, cause))
            .finally(() => { activeOperations--; });
        return {ok: true};
    }

    function poll(ids) {
        const batch = {};
        if (!Array.isArray(ids)) return batch;
        for (const id of ids) {
            const record = requests.get(id);
            if (record && record.result) {
                batch[id] = record.result;
                global.clearTimeout(record.expiry);
                requests.delete(id);
            }
        }
        return batch;
    }

    function cancel(ids) {
        if (!Array.isArray(ids)) return {ok: false};
        for (const id of ids) {
            const record = requests.get(id);
            if (!record) continue;
            global.clearTimeout(record.timer);
            global.clearTimeout(record.expiry);
            requests.delete(id);
        }
        return {ok: true};
    }

    function showFailure(cause) {
        const document = global.document;
        if (!document || document.getElementById("fbinstant-error")) return;
        const panel = document.createElement("section");
        panel.id = "fbinstant-error";
        panel.setAttribute("role", "alert");
        panel.style.cssText = "position:fixed;inset:0;z-index:10000;background:#fff;color:#111;padding:24px;overflow:auto;font:16px sans-serif";
        const custom = config.failureText || {};
        const text = document.createElement("p");
        text.textContent = String(custom.message || FAILURE_TEXT.message).split("{code}").join(errorCode(cause));
        panel.appendChild(text);
        const retry = document.createElement("button");
        retry.textContent = String(custom.retry || FAILURE_TEXT.retry);
        retry.onclick = () => global.location.reload();
        panel.appendChild(retry);
        document.body.appendChild(panel);
    }

    global.FBInstantBridge = {boot, progress, status, submit, poll, cancel, log, showFailure,
        diagnostics: () => ({text: logs.join("\n")}),
        exportLogs: () => logs.join("\n")};
    log("info", "bridge_ready", {environment: config.enabled ? "facebook_target" : "browser"});
})(window);
