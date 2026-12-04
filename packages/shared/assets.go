package shared

import "embed"

//go:embed config/probono.json schemas
var assets embed.FS
