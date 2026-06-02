[build]
builder = "nixpacks"

[deploy]
startCommand = "node index.js"
restartPolicyType = "always"

[[services]]
name = "moonsteps-twitter-agent"

[[services]]
name = "redis"
type = "redis"
