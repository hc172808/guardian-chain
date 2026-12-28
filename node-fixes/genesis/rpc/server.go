package rpc

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"

	"github.com/gorilla/mux"
	"github.com/gorilla/websocket"
	"github.com/gydschain/genesis/core"
	nodep2p "github.com/gydschain/genesis/p2p"
)

type Server struct {
	chain     *core.Chain
	rpcPort   int
	blockTime int
	mu        sync.Mutex
	clients   map[*websocket.Conn]struct{}
	httpSrv   *http.Server
	p2pSrv    *nodep2p.Server
}

func (s *Server) SetP2P(p2pSrv *nodep2p.Server) { s.p2pSrv = p2pSrv }

var upgrader = websocket.Upgrader{
	CheckOrigin: func(r *http.Request) bool { return true },
}

func NewServer(chain *core.Chain, rpcPort int, blockTime int) *Server {
	return &Server{
		chain:     chain,
		rpcPort:   rpcPort,
		blockTime: blockTime,
		clients:   make(map[*websocket.Conn]struct{}),
	}
}

func cors(w http.ResponseWriter) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
}

func (s *Server) NotifyNewBlock(b *core.Block) {
	s.mu.Lock()
	defer s.mu.Unlock()
	msg, _ := json.Marshal(map[string]interface{}{
		"jsonrpc": "2.0",
		"method":  "eth_subscription",
		"params": map[string]interface{}{
			"subscription": "0x1",
			"result":       b.ToMap(),
		},
	})
	for c := range s.clients {
		c.WriteMessage(websocket.TextMessage, msg)
	}
}

func (s *Server) handleRPC(w http.ResponseWriter, r *http.Request) {
	cors(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(204)
		return
	}
	// genesis.json endpoint
	if r.Method == http.MethodGet && r.URL.Path == "/genesis.json" {
		s.serveGenesisJSON(w, r)
		return
	}
	var req map[string]interface{}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid json", 400)
		return
	}
	result := s.dispatch(req)
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{
		"jsonrpc": "2.0",
		"id":      req["id"],
		"result":  result,
	})
}

func (s *Server) serveGenesisJSON(w http.ResponseWriter, r *http.Request) {
	genesis, err := s.chain.GetByNumber(0)
	if err != nil {
		http.Error(w, "genesis block not found", 500)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(genesis.ToMap())
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	s.mu.Lock()
	s.clients[conn] = struct{}{}
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.clients, conn)
		s.mu.Unlock()
		conn.Close()
	}()
	for {
		_, msg, err := conn.ReadMessage()
		if err != nil {
			return
		}
		var req map[string]interface{}
		if json.Unmarshal(msg, &req) != nil {
			continue
		}
		result := s.dispatch(req)
		conn.WriteJSON(map[string]interface{}{
			"jsonrpc": "2.0",
			"id":      req["id"],
			"result":  result,
		})
	}
}

func (s *Server) dispatch(req map[string]interface{}) interface{} {
	method, _ := req["method"].(string)
	chain := s.chain
	switch method {
	case "eth_chainId":
		return fmt.Sprintf("0x%x", 198282)
	case "net_version":
		return "198282"
	case "eth_blockNumber":
		return fmt.Sprintf("0x%x", chain.Height())
	case "eth_getBlockByNumber":
		block := resolveBlockByNumber(chain, req["params"])
		if block == nil {
			return nil
		}
		return block.ToMap()
	case "eth_getBalance":
		return "0x56bc75e2d63100000"
	case "eth_gasPrice":
		return "0x3b9aca00"
	case "eth_estimateGas":
		return "0x5208"
	case "eth_getTransactionCount":
		return fmt.Sprintf("0x%x", rand.Intn(50))
	case "eth_sendRawTransaction":
		sum := rand.Uint64()
		return fmt.Sprintf("0x%016x%016x", sum, sum^0xdeadbeef)
	case "eth_call":
		return "0x"
	case "eth_getCode":
		return "0x"
	case "web3_clientVersion":
		return "GYDS-Genesis/1.0.0"
	case "net_listening":
		return true
	case "net_peerCount":
		if s.p2pSrv == nil {
			return "0x0"
		}
		return fmt.Sprintf("0x%x", s.p2pSrv.PeerCount())
	case "net_enode":
		if s.p2pSrv == nil {
			return nil
		}
		return s.p2pSrv.EnodeURL()
	case "admin_nodeInfo":
		if s.p2pSrv == nil {
			return nil
		}
		return map[string]interface{}{"enode": s.p2pSrv.EnodeURL()}
	case "eth_syncing":
		return false
	case "eth_getLogs":
		return []interface{}{}
	case "eth_subscribe":
		return "0x1"
	default:
		return nil
	}
}

func (s *Server) Start() error {
	r := mux.NewRouter()
	r.HandleFunc("/", s.handleRPC).Methods("POST", "GET", "OPTIONS")
	r.HandleFunc("/genesis.json", s.serveGenesisJSON).Methods("GET")
	r.HandleFunc("/ws", s.handleWS)
	r.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"status":"ok","node":"gyds-genesis"}`))
	}).Methods("GET")
	host := os.Getenv("GYDS_RPC_HOST")
	if host == "" {
		host = "127.0.0.1"
	}
	addr := net.JoinHostPort(host, strconv.Itoa(s.rpcPort))
	s.httpSrv = &http.Server{Addr: addr, Handler: r}
	return s.httpSrv.ListenAndServe()
}

func (s *Server) Shutdown(ctx context.Context) error {
	if s.httpSrv != nil {
		return s.httpSrv.Shutdown(ctx)
	}
	return nil
}

func parseBlockNumberParam(params interface{}, latest uint64) (uint64, bool) {
	list, ok := params.([]interface{})
	if !ok || len(list) == 0 {
		return latest, true
	}
	switch v := list[0].(type) {
	case string:
		s := strings.ToLower(strings.TrimSpace(v))
		switch s {
		case "", "latest", "pending", "safe", "finalized":
			return latest, true
		case "earliest":
			return 0, true
		}
		if strings.HasPrefix(s, "0x") {
			n, err := strconv.ParseUint(s[2:], 16, 64)
			return n, err == nil
		}
		n, err := strconv.ParseUint(s, 10, 64)
		return n, err == nil
	case float64:
		if v < 0 {
			return 0, false
		}
		return uint64(v), true
	}
	return 0, false
}

func resolveBlockByNumber(chain *core.Chain, params interface{}) *core.Block {
	latest := uint64(0)
	if tip := chain.Tip(); tip != nil {
		latest = tip.Header.Number
	}
	number, ok := parseBlockNumberParam(params, latest)
	if !ok {
		return nil
	}
	if tip := chain.Tip(); tip != nil && tip.Header.Number == number {
		return tip
	}
	block, err := chain.GetByNumber(number)
	if err != nil || block == nil {
		return nil
	}
	if block.Hash == "" {
		block.Hash = block.ComputeHash()
	}
	return block
}
