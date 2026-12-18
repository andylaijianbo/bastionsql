package observability

import "net/http"

// Response records the final HTTP status and bytes written to the wire.
// Consecutive trace, logging and metrics middleware share one recorder.
type Response struct {
	http.ResponseWriter
	status, bytes int
}

func RecordResponse(w http.ResponseWriter) *Response {
	if rec, ok := w.(*Response); ok {
		return rec
	}
	return &Response{ResponseWriter: w}
}

func (r *Response) Unwrap() http.ResponseWriter { return r.ResponseWriter }
func (r *Response) Bytes() int                  { return r.bytes }
func (r *Response) Status() int {
	if r.status == 0 {
		return http.StatusOK
	}
	return r.status
}

func (r *Response) WriteHeader(code int) {
	if r.status == 0 && (code >= 200 || code == http.StatusSwitchingProtocols) {
		r.status = code
	}
	r.ResponseWriter.WriteHeader(code)
}

func (r *Response) Write(p []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	n, err := r.ResponseWriter.Write(p)
	r.bytes += n
	return n, err
}

// Flush keeps event streams live through every observer.
func (r *Response) Flush() {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	_ = http.NewResponseController(r.ResponseWriter).Flush()
}
