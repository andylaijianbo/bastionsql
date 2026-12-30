package datasource

import (
	"context"
	"crypto/tls"
	"database/sql"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"

	chdriver "github.com/ClickHouse/clickhouse-go/v2"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/go-sql-driver/mysql"
	mssql "github.com/microsoft/go-mssqldb"
	"github.com/microsoft/go-mssqldb/msdsn"
	go_ora "github.com/sijms/go-ora/v2"
)

// netGuardDialer adapts NetGuard to the dialer interfaces used by the SQL
// Server and Oracle drivers.
type netGuardDialer struct{ ng *NetGuard }

func (d netGuardDialer) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	return d.ng.DialContext(ctx, network, addr)
}

// buildClickHouseOptions accepts either a clickhouse:// URL or discrete host
// fields. Only one address is allowed so NetGuard can pin the destination the
// same way it does for PostgreSQL and MySQL.
func buildClickHouseOptions(conn store.DatasourceConnection, allowInsecure bool) (*chdriver.Options, string, error) {
	if raw := strings.TrimSpace(conn.ConnectionString); raw != "" {
		opts, err := chdriver.ParseDSN(raw)
		if err != nil {
			return nil, "", berr.New(berr.CodeValidationFailed, "Invalid ClickHouse connectionString: expected clickhouse://user:password@host:9000/database with a single host")
		}
		if len(opts.Addr) != 1 {
			return nil, "", berr.New(berr.CodeValidationFailed, "ClickHouse connectionString must specify exactly one host")
		}
		usingTLS := opts.TLS != nil || (conn.SSL != nil && conn.SSL.Enabled)
		addr, host, err := normalizeClickHouseAddr(opts.Addr[0], opts.Protocol, usingTLS)
		if err != nil {
			return nil, "", err
		}
		opts.Addr[0] = addr
		if conn.SSL != nil && conn.SSL.Enabled {
			cfg, _, tErr := BuildTLSConfig(host, conn.SSL, allowInsecure)
			if tErr != nil {
				return nil, "", tErr
			}
			opts.TLS = cfg
		}
		return opts, host, nil
	}
	if strings.TrimSpace(conn.Host) == "" {
		return nil, "", berr.New(berr.CodeValidationFailed, "ClickHouse host is required")
	}
	port := conn.Port
	if port <= 0 {
		port = 9000
		if conn.SSL != nil && conn.SSL.Enabled {
			port = 9440
		}
	}
	opts := &chdriver.Options{
		Addr: []string{net.JoinHostPort(conn.Host, strconv.Itoa(port))},
		Auth: chdriver.Auth{Database: conn.Database, Username: conn.User, Password: conn.Password},
	}
	if conn.SSL != nil && conn.SSL.Enabled {
		cfg, _, err := BuildTLSConfig(conn.Host, conn.SSL, allowInsecure)
		if err != nil {
			return nil, "", err
		}
		opts.TLS = cfg
	}
	return opts, conn.Host, nil
}

func normalizeClickHouseAddr(addr string, protocol chdriver.Protocol, usingTLS bool) (string, string, error) {
	if host, _, err := net.SplitHostPort(addr); err == nil && host != "" {
		return addr, host, nil
	}
	host := strings.Trim(strings.TrimSpace(addr), "[]")
	if host == "" {
		return "", "", berr.New(berr.CodeValidationFailed, "Invalid ClickHouse host")
	}
	port := 9000
	if protocol == chdriver.HTTP {
		port = 8123
		if usingTLS {
			port = 8443
		}
	} else if usingTLS {
		port = 9440
	}
	return net.JoinHostPort(host, strconv.Itoa(port)), host, nil
}

// buildTrinoDSN returns the DSN, the host NetGuard must approve, and an
// optional TLS configuration for the custom HTTP client.
func buildTrinoDSN(conn store.DatasourceConnection, allowInsecure bool) (string, string, *tls.Config, error) {
	if raw := strings.TrimSpace(conn.ConnectionString); raw != "" {
		u, err := url.Parse(raw)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || strings.Contains(u.Host, ",") {
			return "", "", nil, berr.New(berr.CodeValidationFailed, "Invalid Trino connectionString: expected https://user@host:8443?catalog=name&schema=name")
		}
		host := u.Hostname()
		var tlsCfg *tls.Config
		if conn.SSL != nil && conn.SSL.Enabled {
			cfg, _, tErr := BuildTLSConfig(host, conn.SSL, allowInsecure)
			if tErr != nil {
				return "", "", nil, tErr
			}
			tlsCfg = cfg
		}
		return raw, host, tlsCfg, nil
	}
	if strings.TrimSpace(conn.Host) == "" {
		return "", "", nil, berr.New(berr.CodeValidationFailed, "Trino host is required")
	}
	scheme := "http"
	port := conn.Port
	if conn.SSL != nil && conn.SSL.Enabled {
		scheme = "https"
		if port <= 0 {
			port = 8443
		}
	} else if port <= 0 {
		port = 8080
	}
	u := &url.URL{Scheme: scheme, Host: net.JoinHostPort(conn.Host, strconv.Itoa(port))}
	if conn.User != "" {
		if conn.Password != "" {
			u.User = url.UserPassword(conn.User, conn.Password)
		} else {
			u.User = url.User(conn.User)
		}
	}
	if conn.Database != "" {
		q := u.Query()
		q.Set("catalog", conn.Database)
		u.RawQuery = q.Encode()
	}
	var tlsCfg *tls.Config
	if conn.SSL != nil && conn.SSL.Enabled {
		cfg, _, tErr := BuildTLSConfig(conn.Host, conn.SSL, allowInsecure)
		if tErr != nil {
			return "", "", nil, tErr
		}
		tlsCfg = cfg
	}
	return u.String(), conn.Host, tlsCfg, nil
}

func withQueryParam(raw, key, value string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	q := u.Query()
	q.Set(key, value)
	u.RawQuery = q.Encode()
	return u.String()
}

// buildSQLServerDSN accepts sqlserver:// URLs or discrete host fields and
// returns the DSN plus the host NetGuard must approve.
func buildSQLServerDSN(conn store.DatasourceConnection) (string, string, error) {
	if raw := strings.TrimSpace(conn.ConnectionString); raw != "" {
		u, err := url.Parse(raw)
		if err != nil || (u.Scheme != "sqlserver" && u.Scheme != "mssql") || u.Hostname() == "" || strings.Contains(u.Host, ",") {
			return "", "", berr.New(berr.CodeValidationFailed, "Invalid SQL Server connectionString: expected sqlserver://user:password@host:1433?database=name with a single host")
		}
		return raw, u.Hostname(), nil
	}
	if strings.TrimSpace(conn.Host) == "" {
		return "", "", berr.New(berr.CodeValidationFailed, "SQL Server host is required")
	}
	port := conn.Port
	if port <= 0 {
		port = 1433
	}
	u := &url.URL{Scheme: "sqlserver", Host: net.JoinHostPort(conn.Host, strconv.Itoa(port))}
	if conn.User != "" {
		if conn.Password != "" {
			u.User = url.UserPassword(conn.User, conn.Password)
		} else {
			u.User = url.User(conn.User)
		}
	}
	q := u.Query()
	if conn.Database != "" {
		q.Set("database", conn.Database)
	}
	if conn.SSL != nil && conn.SSL.Enabled {
		q.Set("encrypt", "true")
		if conn.SSL.RejectUnauthorized != nil && !*conn.SSL.RejectUnauthorized {
			q.Set("TrustServerCertificate", "true")
		}
	}
	u.RawQuery = q.Encode()
	return u.String(), conn.Host, nil
}

// buildOracleDSN accepts oracle:// URLs or discrete host fields. Oracle's
// service name is carried in the URL path.
func buildOracleDSN(conn store.DatasourceConnection) (string, string, error) {
	if raw := strings.TrimSpace(conn.ConnectionString); raw != "" {
		u, err := url.Parse(raw)
		if err != nil || (u.Scheme != "oracle" && u.Scheme != "oracles") || u.Hostname() == "" || strings.Contains(u.Host, ",") {
			return "", "", berr.New(berr.CodeValidationFailed, "Invalid Oracle connectionString: expected oracle://user:password@host:1521/service with a single host")
		}
		host := u.Hostname()
		if u.Port() == "" {
			u.Host = net.JoinHostPort(host, "1521")
		}
		return u.String(), host, nil
	}
	if strings.TrimSpace(conn.Host) == "" {
		return "", "", berr.New(berr.CodeValidationFailed, "Oracle host is required")
	}
	port := conn.Port
	if port <= 0 {
		port = 1521
	}
	dsn := go_ora.BuildUrl(conn.Host, port, strings.TrimPrefix(conn.Database, "/"), conn.User, conn.Password, nil)
	if conn.SSL != nil && conn.SSL.Enabled {
		u, err := url.Parse(dsn)
		if err != nil {
			return "", "", berr.New(berr.CodeValidationFailed, "Invalid Oracle connectionString")
		}
		q := u.Query()
		q.Set("SSL", "TRUE")
		if conn.SSL.RejectUnauthorized != nil && !*conn.SSL.RejectUnauthorized {
			q.Set("SSL VERIFY", "FALSE")
		}
		u.RawQuery = q.Encode()
		dsn = u.String()
	}
	return dsn, conn.Host, nil
}

func openSQLServerDB(dsn string, ng *NetGuard) (*sql.DB, error) {
	cfg, err := msdsn.Parse(dsn)
	if err != nil {
		return nil, berr.New(berr.CodeValidationFailed, "Invalid SQL Server connectionString")
	}
	connector := mssql.NewConnectorWithProcessQueryText(cfg)
	if ng != nil {
		connector.Dialer = netGuardDialer{ng: ng}
	}
	db := sql.OpenDB(connector)
	db.SetMaxOpenConns(10)
	return db, nil
}

func openOracleDB(conn store.DatasourceConnection, dsn, host string, ng *NetGuard, allowInsecure bool) (*sql.DB, error) {
	connector, ok := go_ora.NewConnector(dsn).(*go_ora.OracleConnector)
	if !ok {
		return nil, berr.New(berr.CodeValidationFailed, "Invalid Oracle connectionString")
	}
	if ng != nil {
		connector.Dialer(netGuardDialer{ng: ng})
	}
	if conn.SSL != nil && conn.SSL.Enabled {
		tlsCfg, _, err := BuildTLSConfig(host, conn.SSL, allowInsecure)
		if err != nil {
			return nil, err
		}
		connector.WithTLSConfig(tlsCfg)
	}
	db := sql.OpenDB(connector)
	db.SetMaxOpenConns(10)
	return db, nil
}

func buildPGConnString(conn store.DatasourceConnection) (string, string, error) {
	if conn.ConnectionString != "" {
		u, err := url.Parse(conn.ConnectionString)
		if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") {
			return "", "", berr.New(berr.CodeValidationFailed, "Invalid PostgreSQL connectionString")
		}
		if u.Query().Has("host") || strings.ContainsAny(u.Host, ",/") || u.Hostname() == "" {
			return "", "", berr.New(berr.CodeValidationFailed, "Multi-host or socket override PostgreSQL URLs are not permitted")
		}
		return conn.ConnectionString, u.Hostname(), nil
	}
	if conn.Host == "" || strings.ContainsAny(conn.Host, ",/") {
		return "", "", berr.New(berr.CodeValidationFailed, "Valid single PostgreSQL host is required")
	}
	port := conn.Port
	if port <= 0 {
		port = 5432
	}
	u := &url.URL{Scheme: "postgres", Host: net.JoinHostPort(conn.Host, strconv.Itoa(port)), Path: "/" + strings.TrimPrefix(conn.Database, "/")}
	if conn.User != "" {
		u.User = url.User(conn.User)
		if conn.Password != "" {
			u.User = url.UserPassword(conn.User, conn.Password)
		}
	}
	if conn.SSL != nil && conn.SSL.Enabled {
		m := conn.SSL.Mode
		if m == "" {
			m = "require"
		}
		u.RawQuery = "sslmode=" + url.QueryEscape(m)
	}
	return u.String(), conn.Host, nil
}

func buildMySQLDSN(conn store.DatasourceConnection, dialNet string, defaultPort ...int) (string, string, error) {
	portDefault := 3306
	if len(defaultPort) > 0 && defaultPort[0] > 0 {
		portDefault = defaultPort[0]
	}
	var cfg *mysql.Config
	var host string
	if raw := strings.TrimSpace(conn.ConnectionString); raw != "" {
		if strings.HasPrefix(raw, "mysql://") {
			u, err := url.Parse(raw)
			if err != nil || u.Hostname() == "" {
				return "", "", berr.New(berr.CodeValidationFailed, "Invalid MySQL connection URL")
			}
			port := u.Port()
			if port == "" {
				port = strconv.Itoa(portDefault)
			}
			cfg, host = mysql.NewConfig(), u.Hostname()
			if u.User != nil {
				cfg.User = u.User.Username()
				cfg.Passwd, _ = u.User.Password()
			}
			cfg.Addr, cfg.DBName = net.JoinHostPort(host, port), strings.TrimPrefix(u.Path, "/")
			if sm := u.Query().Get("ssl-mode"); sm != "" && !strings.EqualFold(sm, "DISABLED") {
				cfg.TLSConfig = "true"
			}
		} else {
			var err error
			if cfg, err = mysql.ParseDSN(raw); err != nil {
				return "", "", berr.New(berr.CodeValidationFailed, fmt.Sprintf("Invalid MySQL DSN: %v", err))
			}
			host = cfg.Addr
			if h, _, sErr := net.SplitHostPort(cfg.Addr); sErr == nil {
				host = h
			}
		}
	} else {
		if conn.Host == "" {
			return "", "", berr.New(berr.CodeValidationFailed, "MySQL host is required")
		}
		port := conn.Port
		if port <= 0 {
			port = portDefault
		}
		host, cfg = conn.Host, mysql.NewConfig()
		cfg.User, cfg.Passwd, cfg.Addr, cfg.DBName = conn.User, conn.Password, net.JoinHostPort(host, strconv.Itoa(port)), conn.Database
		if conn.SSL != nil && conn.SSL.Enabled {
			cfg.TLSConfig = "true"
		}
	}
	cfg.Net, cfg.ParseTime, cfg.AllowAllFiles, cfg.MultiStatements = dialNet, true, false, false
	return cfg.FormatDSN(), host, nil
}
