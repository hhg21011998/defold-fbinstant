-- Facebook Instant Games SDK 8.0 for Defold (HTML5). Self-contained: requires nothing outside fbinstant/,
-- talks only to fbinstant/bundle/web/fbinstant_bridge.js. See fbinstant/README.md.
-- Every request takes a client (fbinstant.new) and a callback that receives {ok = true, data = ...}
-- or {ok = false, error = {code = ...}} from the client's update.
local bridge = require "fbinstant.bridge"

local M = {new = bridge.new, log = bridge.log, environment = bridge.environment,
    export_logs = bridge.export_logs}

local BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
local PNG_PREFIX = "data:image/png;base64,"
local png_cache = {}

function M.start(client, callback)
    return client:request("start", {}, callback)
end

function M.start_ad_flow(client, callback)
    return client:request("start_ad_flow", {}, callback)
end

-- A natural break in the game (after start_ad_flow): shows the interstitial only if one is loaded and the
-- gap since the last one has passed. Result data: {shown = true|false}.
function M.show_interstitial_if_ready(client, callback)
    return client:request("show_interstitial_if_ready", {}, callback)
end

-- Facebook share dialog. options:
--   text   message, up to 300 characters
--   image  a PNG data URL (M.png_data_url), or a table that the page draws with FBInstantConfig.renderImage
-- Closing the dialog is not an error.
function M.share(client, options, callback)
    return client:request("share", {text = options.text, image = options.image}, callback)
end

-- Invite a friend: a random connected friend first, the friend list if declined, then the image is sent
-- to that chat. options: text and image (like share), cta (button label, up to 40 characters), template
-- (a custom_update_templates name in the game's fbapp-config.json). timeout: seconds, optional (the player
-- answers Facebook dialogs). Result data: {invited = true|false}; false = the player cancelled the friend list.
function M.invite_friend(client, options, callback, timeout)
    return client:request("invite_friend", {text = options.text, cta = options.cta, template = options.template,
        image = options.image}, callback, timeout)
end

function M.get_player(client, callback)
    return client:request("player", {}, callback)
end

function M.get_entry_point(client, callback)
    return client:request("entry_point", {}, callback)
end

function M.load_data(client, keys, callback)
    assert(type(keys) == "table" and #keys > 0, "Provide player data keys")
    return client:request("load_data", {keys = keys}, callback)
end

function M.save_data(client, data, callback)
    assert(type(data) == "table", "Provide player data table")
    return client:request("save_data", {data = data}, callback)
end

function M.preload_ad(client, kind, callback)
    return client:request("preload_ad", {kind = kind}, callback)
end

function M.ad_available(client, kind, callback)
    return client:request("ad_available", {kind = kind}, callback)
end

function M.show_ad(client, kind, callback)
    return client:request("show_ad", {kind = kind}, callback)
end

function M.show_banner(client, callback)
    return client:request("show_banner", {}, callback)
end

function M.hide_banner(client, callback)
    return client:request("hide_banner", {}, callback)
end

local function base64_char(index)
    return BASE64:sub(index + 1, index + 1)
end

local function encode_triplet(bytes)
    local first, second, third = bytes:byte(1, 3)
    local second_bits, third_bits = second or 0, third or 0
    return base64_char(math.floor(first / 4))
        .. base64_char(first % 4 * 16 + math.floor(second_bits / 16))
        .. (second and base64_char(second_bits % 16 * 4 + math.floor(third_bits / 64)) or "=")
        .. (third and base64_char(third_bits % 64) or "=")
end

-- A PNG resource (custom_resources in game.project) as a data URL for share/invite_friend; nil if missing.
-- Results are cached per path.
function M.png_data_url(path)
    if not png_cache[path] then
        local bytes = sys.load_resource(path)
        if bytes then
            local remainder = #bytes % 3
            local encoded = bytes:gsub("...", encode_triplet)
            if remainder > 0 then
                encoded = encoded:sub(1, #encoded - remainder) .. encode_triplet(bytes:sub(-remainder))
            end
            png_cache[path] = PNG_PREFIX .. encoded
        end
    end
    return png_cache[path]
end

return M
