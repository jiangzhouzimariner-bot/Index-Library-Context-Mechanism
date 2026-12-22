package ipc

import (
	"context"
	"sync"
)

// GoInvoke starts one plugin invoke on its own goroutine and tracks completion in wg.
// Plugins use it so concurrent MethodInvoke requests run in parallel while shutdown/EOF
// paths can wait for in-flight responses before exiting or closing resources.
func GoInvoke(
	wg *sync.WaitGroup,
	ctx context.Context,
	id any,
	params InvokeParams,
	invoke func(context.Context, InvokeParams) InvokeResult,
	respond func(any, any),
) {
	wg.Add(1)
	go func() {
		defer wg.Done()
		respond(id, invoke(ctx, params))
	}()
}
