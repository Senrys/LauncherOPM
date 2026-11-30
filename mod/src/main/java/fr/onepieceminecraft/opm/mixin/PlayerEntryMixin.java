package fr.onepieceminecraft.opm.mixin;

import java.util.List;
import net.minecraft.client.gui.components.AbstractWidget;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.screens.social.PlayerEntry;
import org.jetbrains.annotations.Nullable;
import org.spongepowered.asm.mixin.Final;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * Les interactions sociales (touche P) : pas de signalement de joueurs sur OPM.
 * Le bouton « Signaler » de chaque joueur disparaît (ni dessiné, ni cliquable, ni
 * atteint au clavier) ; « Masquer dans le tchat » reste.
 */
@Mixin(PlayerEntry.class)
public abstract class PlayerEntryMixin {
    @Shadow @Final private List<AbstractWidget> children;
    @Shadow @Nullable private Button reportButton;

    @Inject(method = "<init>", at = @At("RETURN"))
    private void opm$noReport(CallbackInfo ci) {
        if (reportButton == null) return;
        reportButton.visible = false;
        reportButton.active = false;
        children.remove(reportButton);
    }
}
