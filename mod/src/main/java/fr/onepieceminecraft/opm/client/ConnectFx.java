package fr.onepieceminecraft.opm.client;

import fr.onepieceminecraft.opm.mixin.ConnectScreenAccessor;
import net.minecraft.Util;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.screens.ConnectScreen;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.network.chat.contents.TranslatableContents;

/**
 * La connexion au serveur : dans le laboratoire, une porte s'ouvre en iris de
 * gros pixels — le champ des portes d'OPMTech — et ondule jusqu'à l'entrée dans
 * le monde. Au centre, l'avancement en pourcentage ; les repères qui tournent
 * autour s'allument à mesure.
 *
 * <p>Ouvert du clic sur « Rejoindre » (écran de connexion) à l'arrivée dans le
 * monde, « Chargement du terrain… » compris (mixin/ReceivingLevelScreenMixin).
 * Dessiné sous le texte et le bouton de l'écran.
 *
 * <p>La connexion ne dit pas où elle en est : le pourcentage suit ses étapes
 * (serveur, identification, chiffrement, entrée dans le monde, terrain), chacune
 * sur sa plage, et avance dans la plage au fil du temps sans jamais l'atteindre
 * — il ne recule jamais, et ne touche 100 % qu'à l'arrivée.
 */
public final class ConnectFx {
    private static final int CELL = 6;
    private static boolean active;
    /** Ouverture du champ, début de l'étape en cours (ms). */
    private static long opened;
    private static long stageSince;
    private static String stage = "";
    private static double shown;
    private static long lastFrame;

    private ConnectFx() {}

    /** Une connexion commence (écran de connexion). Sans effet si elle est déjà en cours. */
    public static void begin() {
        if (active) return;
        active = true;
        opened = Util.getMillis();
        stageSince = opened;
        stage = "";
        shown = 0;
        lastFrame = opened;
    }

    /** Arrivée dans le monde, ou retour à l'écran titre : le champ se referme. */
    public static void end() {
        active = false;
    }

    /** Chaque tick : dans le monde, terrain chargé, le champ se referme. */
    public static void tick() {
        if (!active) return;
        Minecraft mc = Minecraft.getInstance();
        if (mc.level != null && !(mc.screen instanceof ConnectScreen)
                && !(mc.screen instanceof net.minecraft.client.gui.screens.ReceivingLevelScreen)) {
            end();
        }
    }

    public static boolean active() {
        return active;
    }

    /** L'étape en cours, et sa plage de pourcentage {début, fin, constante de temps en s}. */
    private static double[] range(String key) {
        return switch (key) {
            case "connect.authorizing" -> new double[]{18, 34, 1.5};
            case "connect.encrypting" -> new double[]{34, 46, 1.5};
            case "connect.joining", "connect.reconfiguring", "connect.transferring" -> new double[]{46, 80, 5};
            case "terrain" -> new double[]{80, 99, 2.5};
            default -> new double[]{0, 18, 1.5};
        };
    }

    private static String stageOf(Screen screen) {
        if (screen instanceof ConnectScreen) {
            var status = ((ConnectScreenAccessor) screen).opm$status();
            return status != null && status.getContents() instanceof TranslatableContents t ? t.getKey() : "connect.connecting";
        }
        return "terrain";
    }

    /** Le pourcentage affiché, 0 → 99. */
    private static double progress(Screen screen, long now) {
        String key = stageOf(screen);
        if (!key.equals(stage)) {
            // Les étapes ne reviennent pas en arrière : une plage plus basse est ignorée.
            if (range(key)[1] >= range(stage)[1] || stage.isEmpty()) {
                stage = key;
                stageSince = now;
            }
        }
        double[] r = range(stage);
        double k = 1 - Math.exp(-(now - stageSince) / 1000.0 / r[2]);
        double target = r[0] + (r[1] - r[0]) * k;
        // Le chiffre rattrape la cible en douceur (un saut d'étape ne se voit pas).
        double dt = Math.min(0.25, (now - lastFrame) / 1000.0);
        lastFrame = now;
        if (target > shown) shown += (target - shown) * (1 - Math.exp(-dt / 0.3));
        return Math.min(99, shown);
    }

    public static void render(Screen screen, GuiGraphics g) {
        begin();
        long now = Util.getMillis();
        double t = (now - opened) / 1000.0;
        double pct = progress(screen, now);
        var window = Minecraft.getInstance().getWindow();
        int k = Math.max(1, window.getHeight() / 270);
        int vw = (int) Math.ceil(window.getWidth() / (double) k);
        int vh = (int) Math.ceil(window.getHeight() / (double) k);
        float s = (float) (k / window.getGuiScale());
        boolean corrupted = OpmSession.get().corrupted();
        int accent = Terminal.accent(corrupted);
        int core = Terminal.core(corrupted);

        g.pose().pushPose();
        g.pose().scale(s, s, 1);
        double open = LabScene.ease(t / 1.1);
        double ox = vw / 2.0;
        double oy = vh * 0.44;
        double radius = Math.min(vw * 0.4, vh * 0.36) * open;
        int n = (int) Math.ceil(radius / CELL) + 2;
        double ticks = t * 20;
        for (int cy = -n; cy <= n; cy++) {
            for (int cx = -n; cx <= n; cx++) {
                double px = (cx + 0.5) * CELL;
                double py = (cy + 0.5) * CELL;
                double dist = Math.hypot(px, py);
                // Un bord dentelé, qui respire.
                double angle = Math.atan2(py, px);
                double edge = radius + Math.sin(angle * 6 + ticks * 0.05) * 3;
                if (dist > edge) continue;
                int x = (int) (ox + cx * CELL);
                int y = (int) (oy + cy * CELL);
                if (dist > edge - CELL * 1.1) {
                    g.fill(x, y, x + CELL, y + CELL, Terminal.argb(core, 0.9));
                    continue;
                }
                double d = dist / (radius + 1) * 3.2;
                double wave = 0.5 + 0.5 * Math.sin(4.2 * d - 0.22 * ticks + 0.8 * Math.sin(6 * angle + 0.05 * ticks));
                double rim = LabScene.seg(dist / (radius + 1), 0.45, 1);
                g.fill(x, y, x + CELL, y + CELL, Terminal.argb(0x05080C, 0.78));
                g.fill(x, y, x + CELL, y + CELL, Terminal.argb(accent, (0.05 + 0.45 * rim) * Math.round(wave * 4) / 4.0));
            }
        }
        if (open > 0.6) {
            double a = (open - 0.6) * 2.5;
            // Les repères de calage, qui tournent autour : allumés à mesure de l'avancement.
            int lit = (int) Math.floor(pct / 100 * 24);
            for (int i = 0; i < 24; i++) {
                double ang = -Math.PI / 2 + i * Math.PI / 12 + t * 0.5;
                int x = (int) Math.round(ox + Math.cos(ang) * (radius + 14));
                int y = (int) Math.round(oy + Math.sin(ang) * (radius + 14));
                boolean on = i < lit;
                boolean hot = i == lit && (int) (t * 4) % 2 == 0;
                int color = on ? Terminal.GOLD : hot ? core : accent;
                g.fill(x - 1, y - 1, x + 2, y + 2, Terminal.argb(color, a * (on || hot ? 1 : 0.35)));
            }
            // Le pourcentage, au cœur du champ.
            String label = (int) Math.floor(pct) + " %";
            float scale = 3f;
            float ty = (float) oy - 3.5f * scale;
            PixelFont.drawCentered(g, label, (float) ox + scale, ty + scale, 0x05080C, (float) (0.8 * a), scale);
            PixelFont.drawCentered(g, label, (float) ox, ty, Terminal.GOLD_LIGHT, (float) a, scale);
        }
        g.pose().popPose();
    }
}
