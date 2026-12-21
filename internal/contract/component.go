package contract

import (
	"encoding/json"
	"slices"
)

// ComponentKinds returns the supported kinds in display order.
func ComponentKinds() []string {
	return []string{"param_schema", "mask_profile", "row_scope", "guardrail_profile"}
}

func IsComponentKind(kind string) bool {
	return slices.Contains(ComponentKinds(), kind)
}

// Only authored component fields participate in plans. Store audit fields never
// enter the equality check or the request payload.
type ComponentSpec struct {
	ID          string          `json:"id"`
	Kind        string          `json:"kind"`
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Spec        json.RawMessage `json:"spec"`
}
