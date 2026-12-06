import { useState } from "react";
import { Activity, Cpu, Shield, ArrowRight, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useQueryClient } from "@tanstack/react-query";

export default function Landing() {
  const qc = useQueryClient();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [firstName, setFirstName] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      const endpoint = mode === "login" ? "/api/login" : "/api/register";
      const body: any = { username, password };
      if (mode === "register" && firstName) body.firstName = firstName;

      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message || "Something went wrong");
        return;
      }
      // Re-fetch auth state — App.tsx will redirect to dashboard
      await qc.invalidateQueries({ queryKey: ["/api/auth/user"] });
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col md:flex-row bg-background font-sans overflow-hidden">
      {/* Left Panel */}
      <div className="w-full md:w-[55%] relative flex flex-col justify-between p-8 md:p-16 lg:p-24 border-r border-white/5">
        <div className="absolute inset-0 bg-[url('https://images.unsplash.com/photo-1639322537228-f710d846310a?q=80&w=2000&auto=format&fit=crop')] bg-cover bg-center opacity-5 mix-blend-screen pointer-events-none" />
        <div className="absolute top-[-20%] left-[-10%] w-[70%] h-[70%] bg-primary/20 rounded-full blur-[120px] pointer-events-none" />
        <div className="absolute bottom-[-10%] right-[-20%] w-[60%] h-[60%] bg-cyan-500/10 rounded-full blur-[100px] pointer-events-none" />

        <div className="relative z-10">
          <div className="flex items-center space-x-3 mb-16">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-tr from-primary to-cyan-400 flex items-center justify-center shadow-lg shadow-primary/20">
              <Activity className="w-6 h-6 text-primary-foreground" />
            </div>
            <span className="font-display font-bold text-2xl tracking-wide text-white">Stoxify</span>
          </div>

          <h1 className="text-5xl lg:text-7xl font-display font-bold text-white leading-[1.1] mb-6 tracking-tight">
            The Hybrid <br />
            <span className="text-gradient">Allocation Engine</span>
          </h1>

          <p className="text-xl text-muted-foreground max-w-lg leading-relaxed mb-12">
            Stoxify combines quantitative market metrics with your distinct behavioral footprint to
            construct highly personalized, high-conviction portfolios.
          </p>

          <div className="space-y-6">
            <div className="flex items-center space-x-4">
              <div className="w-12 h-12 rounded-full bg-secondary/50 flex items-center justify-center border border-white/5">
                <Cpu className="w-5 h-5 text-cyan-400" />
              </div>
              <div>
                <h4 className="font-bold text-cyan-400 drop-shadow-[0_0_8px_#22d3ee]">
                  Tensor-weighted Scoring
                </h4>
                <p className="text-sm text-muted-foreground">
                  8-metric normalization: CAGR, Sharpe, Sortino, Alpha & more.
                </p>
              </div>
            </div>
            <div className="flex items-center space-x-4">
              <div className="w-12 h-12 rounded-full bg-secondary/50 flex items-center justify-center border border-white/5">
                <Shield className="w-5 h-5 text-primary" />
              </div>
              <div>
                <h4 className="font-bold text-gradient drop-shadow-[0_0_8px_#22d3ee]">
                  Behavioral Alignment
                </h4>
                <p className="text-sm text-muted-foreground">
                  Portfolio constraints driven by your actual risk tolerance.
                </p>
              </div>
            </div>
          </div>
        </div>

        <div className="relative z-10 mt-20 text-sm text-muted-foreground/60 font-medium">
          © {new Date().getFullYear()} Stoxify Capital. Institutional grade tooling.
        </div>
      </div>

      {/* Right Panel: Auth Form */}
      <div className="w-full md:w-[45%] flex items-center justify-center p-8 md:p-16 relative bg-secondary/10">
        <div className="w-full max-w-md space-y-6 relative z-10 glass-card p-10 rounded-3xl">
          <div className="text-center">
            <h2 className="text-3xl font-display font-bold text-white mb-2">
              {mode === "login" ? "Welcome back" : "Create account"}
            </h2>
            <p className="text-muted-foreground text-sm">
              {mode === "login"
                ? "Sign in to access your investment profiles."
                : "Start building your behavioral portfolio."}
            </p>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            {mode === "register" && (
              <div className="space-y-1.5">
                <Label htmlFor="firstName" className="text-zinc-300 text-xs uppercase tracking-widest">
                  First Name (optional)
                </Label>
                <Input
                  id="firstName"
                  value={firstName}
                  onChange={(e) => setFirstName(e.target.value)}
                  placeholder="Alex"
                  className="bg-white/5 border-white/10 text-white placeholder:text-zinc-600"
                />
              </div>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="username" className="text-zinc-300 text-xs uppercase tracking-widest">
                Username
              </Label>
              <Input
                id="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="your_username"
                required
                className="bg-white/5 border-white/10 text-white placeholder:text-zinc-600"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="password" className="text-zinc-300 text-xs uppercase tracking-widest">
                Password
              </Label>
              <Input
                id="password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                required
                className="bg-white/5 border-white/10 text-white placeholder:text-zinc-600"
              />
            </div>

            {error && <p className="text-red-400 text-sm text-center">{error}</p>}

            <Button
              type="submit"
              disabled={loading}
              className="w-full h-12 text-base rounded-xl bg-white hover:bg-white/90 text-black font-semibold flex items-center justify-center group"
            >
              {loading ? (
                <Loader2 className="w-5 h-5 animate-spin" />
              ) : (
                <>
                  {mode === "login" ? "Sign In" : "Create Account"}
                  <ArrowRight className="ml-2 w-4 h-4 group-hover:translate-x-1 transition-transform" />
                </>
              )}
            </Button>
          </form>

          <div className="text-center">
            <button
              type="button"
              onClick={() => { setMode(mode === "login" ? "register" : "login"); setError(""); }}
              className="text-sm text-muted-foreground hover:text-white transition-colors"
            >
              {mode === "login" ? "Don't have an account? Create one" : "Already have an account? Sign in"}
            </button>
          </div>

          <p className="text-xs text-muted-foreground/60 text-center">
            By continuing, you agree to our Terms of Service and Risk Disclosures.
          </p>
        </div>
      </div>
    </div>
  );
}
