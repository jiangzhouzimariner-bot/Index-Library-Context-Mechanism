// Command CraftAny-Context-Index runs CraftAny's built-in Ability decoupled two-tier
// lossless index context engine (CraftAny-Context-Index) over 4-method stdio IPC.
package main

import (
	"context"
	"os"
	"os/signal"
	"syscall"

	"craftany/builtin_plugins/CraftAny-Context-Index/contextindex"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	contextindex.RunStdio(ctx)
}
