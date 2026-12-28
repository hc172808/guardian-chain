package rpc

import (
	"fmt"
	"strconv"
	"testing"

	"github.com/gydschain/rpcnode/core"
)

func TestChainIDMethodsUseConfiguredNetwork(t *testing.T) {
	for _, chainID := range []int64{198282, 198281} {
		server := NewServer(core.NewChain(core.GydsGenesis), 0, 0, "127.0.0.1", nil, chainID)

		if got, want := server.dispatch(map[string]interface{}{"method": "eth_chainId"}), fmt.Sprintf("0x%x", chainID); got != want {
			t.Errorf("eth_chainId for %d = %v, want %s", chainID, got, want)
		}
		if got, want := server.dispatch(map[string]interface{}{"method": "net_version"}), strconv.FormatInt(chainID, 10); got != want {
			t.Errorf("net_version for %d = %v, want %s", chainID, got, want)
		}
	}
}

func TestGetBlockByNumberReturnsRequestedBlock(t *testing.T) {
	chain := core.NewChain(core.GydsGenesis)
	chain.MintBlock("0x0000000000000000000000000000000000000001", nil)
	chain.MintBlock("0x0000000000000000000000000000000000000001", nil)
	server := NewServer(chain, 0, 0, "127.0.0.1", nil, 198282)

	genesis := server.dispatch(map[string]interface{}{
		"method": "eth_getBlockByNumber",
		"params": []interface{}{"0x0", false},
	})
	genesisMap, ok := genesis.(map[string]interface{})
	if !ok {
		t.Fatalf("eth_getBlockByNumber(0x0) returned %T, want object", genesis)
	}
	if got := genesisMap["number"]; got != "0x0" {
		t.Fatalf("block zero number = %v, want 0x0", got)
	}
	hash, _ := genesisMap["hash"].(string)
	if len(hash) != 66 || hash[:2] != "0x" {
		t.Fatalf("block zero hash = %q, want 0x-prefixed 32-byte hash", hash)
	}
	if got := genesisMap["timestamp"]; got != "0x6553f100" {
		t.Fatalf("block zero timestamp = %v, want 0x6553f100", got)
	}

	latest := server.dispatch(map[string]interface{}{
		"method": "eth_getBlockByNumber",
		"params": []interface{}{"latest", false},
	})
	latestMap, ok := latest.(map[string]interface{})
	if !ok || latestMap["number"] != "0x2" {
		t.Fatalf("eth_getBlockByNumber(latest) = %#v, want block 0x2", latest)
	}
}
