package store

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// The indexer migrates as the login it has on the shared instance: every
// table and goose_db_version land in the login's own schema, through the
// search_path set on the role, and none in public.
func TestProductionRole(t *testing.T) {
	databaseURL, role, ctx := productionRole(t)
	s, err := Open(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	want := []string{"cursors", "goose_db_version", "grant_notices", "grants", "receipts", "transfers"}
	pool := s.pool
	rows, err := pool.Query(ctx, `SELECT schemaname::text, tablename::text FROM pg_tables WHERE tableowner = $1 ORDER BY tablename`, role)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for rows.Next() {
		var schema, table string
		if err := rows.Scan(&schema, &table); err != nil {
			t.Fatal(err)
		}
		if schema != role {
			t.Errorf("table %s is in schema %s, want %s", table, schema, role)
		}
		got = append(got, table)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got, want) {
		t.Errorf("tables %v, want %v", got, want)
	}
}

// productionRole makes a login as the shared instance has it: no superuser,
// owner of a schema of its own name and of nothing else, that schema its
// search_path, and no right on public. It returns the login's URL, with no
// search_path in it, and the login's name. It needs a superuser in
// INDEXER_TEST_DATABASE_URL, and skips the test otherwise; what it changes
// on public it puts back.
func productionRole(t *testing.T) (string, string, context.Context) {
	t.Helper()
	databaseURL := os.Getenv("INDEXER_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("INDEXER_TEST_DATABASE_URL is not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	admin, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { admin.Close(context.Background()) })
	var super, usage, create bool
	if err := admin.QueryRow(ctx, `SELECT rolsuper, has_schema_privilege('public', 'public', 'USAGE'), has_schema_privilege('public', 'public', 'CREATE')
		FROM pg_roles WHERE rolname = current_user`).Scan(&super, &usage, &create); err != nil {
		t.Fatal(err)
	}
	if !super {
		t.Skip("INDEXER_TEST_DATABASE_URL is not a superuser's: it cannot make the login")
	}

	role := fmt.Sprintf("indexer_role_%d", time.Now().UnixNano())
	password := fmt.Sprintf("pw%d", time.Now().UnixNano())
	for _, statement := range []string{
		"CREATE ROLE " + role + " LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '" + password + "'",
		"CREATE SCHEMA " + role + " AUTHORIZATION " + role,
		"ALTER ROLE " + role + " SET search_path = " + role,
		"REVOKE ALL ON SCHEMA public FROM PUBLIC",
	} {
		if _, err := admin.Exec(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	// Registered before the test's own cleanups, so it runs after they have
	// closed the login's pools.
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		statements := []string{"DROP SCHEMA " + role + " CASCADE", "DROP ROLE " + role}
		if usage {
			statements = append(statements, "GRANT USAGE ON SCHEMA public TO PUBLIC")
		}
		if create {
			statements = append(statements, "GRANT CREATE ON SCHEMA public TO PUBLIC")
		}
		for _, statement := range statements {
			if _, err := admin.Exec(cleanup, statement); err != nil {
				t.Error(err)
			}
		}
	})
	var publicUsage, publicCreate bool
	if err := admin.QueryRow(ctx, `SELECT has_schema_privilege($1, 'public', 'USAGE'), has_schema_privilege($1, 'public', 'CREATE')`, role).
		Scan(&publicUsage, &publicCreate); err != nil {
		t.Fatal(err)
	}
	if publicUsage || publicCreate {
		t.Fatalf("the login still has rights on public: usage %v, create %v", publicUsage, publicCreate)
	}

	u, err := url.Parse(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	u.User = url.UserPassword(role, password)
	query := u.Query()
	query.Del("search_path")
	u.RawQuery = query.Encode()
	return u.String(), role, ctx
}
