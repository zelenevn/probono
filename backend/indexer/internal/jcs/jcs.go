// Package jcs writes the parts of canonical JSON (RFC 8785) the indexer's
// message readers rebuild a message with, so each can compare its rebuild with
// the payload byte for byte.
package jcs

import "bytes"

// WriteString writes a JSON string the RFC 8785 way: only the quote, the
// backslash and control characters are escaped, the short escapes where JSON
// has them and \u00xx in lower case otherwise. encoding/json also escapes <,
// > and &, which would change the bytes.
//
// s is taken to be valid UTF-8; its bytes above 0x7f are written as they are.
func WriteString(b *bytes.Buffer, s string) {
	const hexDigits = "0123456789abcdef"
	b.WriteByte('"')
	for i := 0; i < len(s); i++ {
		switch c := s[i]; {
		case c == '"':
			b.WriteString(`\"`)
		case c == '\\':
			b.WriteString(`\\`)
		case c == '\b':
			b.WriteString(`\b`)
		case c == '\f':
			b.WriteString(`\f`)
		case c == '\n':
			b.WriteString(`\n`)
		case c == '\r':
			b.WriteString(`\r`)
		case c == '\t':
			b.WriteString(`\t`)
		case c < 0x20:
			b.WriteString(`\u00`)
			b.WriteByte(hexDigits[c>>4])
			b.WriteByte(hexDigits[c&0xf])
		default:
			b.WriteByte(c)
		}
	}
	b.WriteByte('"')
}
