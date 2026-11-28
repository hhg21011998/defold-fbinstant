local M = {}
local Client = {}
Client.__index = Client

local REQUEST_TIMEOUT = 65
local MAX_PENDING = 32
local next_client = 0

local function run(method, payload)
    if not html5 then
        return nil, "UNSUPPORTED_PLATFORM"
    end
    local serialized, encoded = pcall(function()
        return json.encode(json.encode(payload))
    end)
    if not serialized then
        return nil, "INVALID_ARGUMENT"
    end
    local ok, result = pcall(html5.run,
        "JSON.stringify(window.FBInstantBridge ? window.FBInstantBridge."
        .. method .. "(JSON.parse(" .. encoded .. ")) : null)")
    if not ok then
        return nil, "BRIDGE_ERROR"
    end
    local decoded, value = pcall(json.decode, result)
    if not decoded or type(value) ~= "table" then
        return nil, "BRIDGE_UNAVAILABLE"
    end
    return value
end

local function failure(code)
    return {ok = false, error = {code = code, message = "Facebook request did not complete."}}
end

function M.new()
    next_client = next_client + 1
    return setmetatable({prefix = tostring(next_client) .. ":", sequence = 0,
        pending = {}, count = 0, closed = false}, Client)
end

-- timeout (seconds) is optional; dialogs that wait for the player pass a longer one.
function Client:request(operation, args, callback, timeout)
    assert(not self.closed, "Facebook client is closed")
    assert(type(callback) == "function", "Facebook callback is required")
    assert(self.count < MAX_PENDING, "Too many pending Facebook requests")
    self.sequence = self.sequence + 1
    local id = self.prefix .. self.sequence
    local entry = {callback = callback, elapsed = 0, timeout = timeout or REQUEST_TIMEOUT}
    self.pending[id] = entry
    self.count = self.count + 1
    local ack, err = run("submit", {id = id, operation = operation, args = args or {}})
    if not ack or not ack.ok then
        entry.result = ack or failure(err)
    end
    return id
end

function Client:update(dt)
    if self.closed or self.count == 0 then
        return
    end
    local ids = {}
    for id in pairs(self.pending) do
        ids[#ids + 1] = id
    end
    local batch = run("poll", ids)
    local ready = {}
    for _, id in ipairs(ids) do
        local entry = self.pending[id]
        entry.elapsed = entry.elapsed + dt
        local result = entry.result or (batch and batch[id])
        if not result and entry.elapsed >= entry.timeout then
            result = failure("TIMEOUT")
            run("cancel", {id})
        end
        if result then
            self.pending[id] = nil
            self.count = self.count - 1
            ready[#ready + 1] = {callback = entry.callback, result = result}
        end
    end
    -- Execute only from the owner's update, preserving Defold script/GUI context.
    for _, item in ipairs(ready) do
        if self.closed then
            break
        end
        local ok = pcall(item.callback, item.result)
        if not ok then
            M.log("error", "callback_failed", {code = "LUA_CALLBACK_ERROR"})
        end
    end
end

function Client:close()
    if self.closed then
        return
    end
    local ids = {}
    for id in pairs(self.pending) do
        ids[#ids + 1] = id
    end
    if #ids > 0 then
        run("cancel", ids)
    end
    self.closed = true
    self.pending = {}
    self.count = 0
end

function M.log(level, event, details)
    local result = run("log", {level = level, event = event, details = details or {}})
    if not result and (not sys or sys.get_config_int("facebook.log_enabled", 1) ~= 0) then
        -- Desktop log intentionally excludes arbitrary payloads and exception text.
        local code = details and details.code
        local suffix = type(code) == "string" and code:match("^[A-Z][A-Z0-9_]*$")
            and (" code=" .. code:sub(1, 64)) or ""
        print("[FBInstant] " .. tostring(level) .. " "
            .. tostring(event):gsub("[^%w_.:-]", "_"):sub(1, 80) .. suffix)
    end
end

function M.export_logs()
    local report = run("diagnostics", {})
    return report and report.text or "[FBInstant] Browser log history is unavailable on this platform."
end

function M.environment()
    if not html5 then
        return "desktop"
    end
    local status = run("status", {})
    return status and status.environment or "browser"
end

return M
