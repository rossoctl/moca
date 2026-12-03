//go:build unix

package conformance

import (
	"bufio"
	"errors"
	"net"
	"net/http"
	"net/textproto"
	"slices"
	"testing"
)

const userinfoURL = "http://user:pw@up.test:8080/a/b%20c?token=t&x=1"

// listen starts a listener closed with the test, and dials a guest to it.
func listen(t *testing.T) (net.Listener, *guest) {
	t.Helper()
	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = lis.Close() })
	c, err := net.Dial("tcp", lis.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	g := &guest{c: c, br: bufio.NewReader(c)}
	t.Cleanup(g.close)
	return lis, g
}

// guest.get's request, as sent: the request target is the URL as given, userinfo included,
// for the proxy to strip, and the one Host header is the authority without it (RFC 9110
// §7.2), as a real client sends it.
func TestGuestGetSendsAHostHeaderWithoutUserinfo(t *testing.T) {
	lis, g := listen(t)
	type request struct {
		line string
		host []string
		err  error
	}
	got := make(chan request, 1)
	go func() {
		c, err := lis.Accept()
		if err != nil {
			got <- request{err: err}
			return
		}
		defer c.Close()
		tp := textproto.NewReader(bufio.NewReader(c))
		line, err := tp.ReadLine()
		hdr, herr := tp.ReadMIMEHeader()
		got <- request{line: line, host: hdr.Values("Host"), err: errors.Join(err, herr)}
		_, _ = c.Write([]byte("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"))
	}()

	if _, err := g.get(userinfoURL); err != nil {
		t.Fatalf("get: %v", err)
	}
	r := <-got
	if r.err != nil {
		t.Fatalf("read the request: %v", r.err)
	}
	if want := "GET " + userinfoURL + " HTTP/1.1"; r.line != want {
		t.Errorf("request line = %q, want %q: the target must keep the URL as given", r.line, want)
	}
	if want := []string{"up.test:8080"}; !slices.Equal(r.host, want) {
		t.Errorf("Host = %q, want %q: userinfo has no place in a Host header", r.host, want)
	}
}

// A proxy on Go's net/http server reads that request rather than refusing it before any
// handler runs (400 malformed Host header).
func TestGuestGetIsReadByANetHTTPServer(t *testing.T) {
	lis, g := listen(t)
	srv := &http.Server{Handler: http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})}
	go func() { _ = srv.Serve(lis) }()
	t.Cleanup(func() { _ = srv.Close() })

	r, err := g.get(userinfoURL)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if r.status != http.StatusOK {
		t.Fatalf("status %d (%q): a proxy on net/http refused the request before any handler ran", r.status, r.body)
	}
}
