package store

// Invocation channels record which surface produced an InvocationRecord. They
// are persisted, so their values are a storage contract: readers filter on
// them to separate consumer traffic from authoring-plane and smoke calls.
const (
	ChannelHTTP  = "http"
	ChannelMCP   = "mcp"
	ChannelDebug = "debug"
	// ChannelWorkflowStep is a workflow's child call made on behalf of a consumer.
	ChannelWorkflowStep = "workflow-step"
	// ChannelAcceptanceStep is a workflow child call made while a candidate's
	// acceptance cases run.
	ChannelAcceptanceStep = "acceptance-step"
	// ChannelWorkflowDebug is a workflow child call made from Studio debug.
	ChannelWorkflowDebug = "workflow-debug"
	// SmokeChannelPrefix marks calls made in smoke mode; SmokeChannel builds them.
	SmokeChannelPrefix = "smoke-"
)

// SmokeChannel returns the persisted channel of a smoke-mode call made through channel.
func SmokeChannel(channel string) string { return SmokeChannelPrefix + channel }

// Invocation outcomes.
const (
	OutcomeAllow  = "allow"
	OutcomeDenied = "denied"
	OutcomeError  = "error"
)

// Synthetic identities used by in-process authoring calls. They never belong
// to a real consumer or binding, so readers can exclude their traffic.
const (
	AcceptanceRunnerConsumerID = "acceptance-runner"
	AcceptanceBindingID        = "acceptance-binding"
	WorkflowDebugIdentityID    = "workflow-debug"
)
