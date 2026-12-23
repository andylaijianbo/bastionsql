import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff, Moon, Shield, Sun } from "lucide-react";
import { api, errorMessage, type SessionPayload } from "../api/client";
import { persistLocale, type SupportedLocale } from "../i18n";
import type { ThemeMode } from "../theme";
import { Button } from "./ui/button";
import { Card, CardContent } from "./ui/card";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { ActionButton, NoticeBanner } from "./ui";

interface LoginViewProps {
  theme: ThemeMode;
  onToggleTheme: () => void;
  onSuccess: (session: SessionPayload) => void;
}

export default function LoginView({ theme, onToggleTheme, onSuccess }: LoginViewProps) {
  const { t, i18n } = useTranslation();
  const locale: SupportedLocale = i18n.language === "zh" ? "zh" : "en";

  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [ssoEnabled, setSsoEnabled] = useState(false);

  useEffect(() => {
    const loginError = new URLSearchParams(window.location.search).get("login_error");
    if (loginError) setErrorMsg(loginError);
    let active = true;
    fetch("/auth/oidc/config", { credentials: "same-origin" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (active && data && data.enabled === true) setSsoEnabled(true);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const toggleLanguage = () => {
    const next: SupportedLocale = locale === "en" ? "zh" : "en";
    persistLocale(next);
    void i18n.changeLanguage(next);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await api.login(username.trim(), password);
      onSuccess(res);
    } catch (err) {
      setErrorMsg(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="relative flex min-h-svh items-center justify-center bg-background px-6 py-12 text-foreground">
      <div className="absolute right-6 top-5 z-10 flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="icon"
          onClick={onToggleTheme}
          title={theme === "dark" ? t("themeLight") : t("themeDark")}
          aria-label={theme === "dark" ? t("themeLight") : t("themeDark")}
          className="h-8 w-8"
        >
          {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </Button>
        <Button
          id="langToggleBtn"
          type="button"
          variant="outline"
          size="sm"
          onClick={toggleLanguage}
          className="h-8 px-3 text-xs font-medium"
        >
          {t("langToggleLabel")}
        </Button>
      </div>

      <main className="w-full max-w-sm">
        <div className="mb-6 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary text-primary-foreground shadow-sm">
            <Shield className="h-5 w-5" />
          </div>
          <h1 className="text-xl font-bold tracking-tight text-foreground">BastionSQL</h1>
        </div>

        <Card className="gap-0 py-6 shadow-sm">
          <CardContent className="space-y-4">
            {errorMsg && <NoticeBanner kind="err" text={errorMsg} />}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="bastion-username" className="text-xs text-muted-foreground">
                  {t("login.username")}
                </Label>
                <Input
                  id="bastion-username"
                  name="username"
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder={t("login.usernamePlaceholder")}
                  className="h-9"
                  required
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="bastion-password" className="text-xs text-muted-foreground">
                  {t("login.password")}
                </Label>
                <div className="relative">
                  <Input
                    id="bastion-password"
                    name="password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={t("login.passwordPlaceholder")}
                    className="h-9 pr-10"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={t("login.togglePasswordVisibility")}
                    aria-pressed={showPassword}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground transition-colors hover:text-foreground"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <ActionButton
                type="submit"
                variant="primary"
                pending={submitting}
                className="mt-2 h-9 w-full text-sm font-semibold"
              >
                {submitting ? t("login.signingIn") : t("login.submit")}
              </ActionButton>

              {ssoEnabled && (
                <>
                  <div className="relative text-center text-[11px] uppercase tracking-wide text-muted-foreground">
                    <span className="relative z-10 bg-card px-2">{t("login.or")}</span>
                    <span className="absolute left-0 top-1/2 h-px w-full bg-border" />
                  </div>
                  <Button asChild variant="outline" className="h-9 w-full text-sm">
                    <a href="/auth/oidc/start">{t("login.sso")}</a>
                  </Button>
                </>
              )}
            </form>
          </CardContent>
        </Card>
      </main>
    </div>
  );
}
