package fr.onepieceminecraft.opm.mixin;

import fr.onepieceminecraft.opm.client.ConnectFx;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.screens.ReceivingLevelScreen;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * « Chargement du terrain… » : à l'arrivée sur le serveur, le champ de
 * l'écran de connexion reste ouvert, et son pourcentage continue (client/ConnectFx).
 * Pas aux portails, en jeu : le champ n'est ouvert que pendant une connexion.
 */
@Mixin(ReceivingLevelScreen.class)
public abstract class ReceivingLevelScreenMixin {
    @Inject(method = "renderBackground", at = @At("TAIL"))
    private void opm$field(GuiGraphics graphics, int mouseX, int mouseY, float partialTick, CallbackInfo ci) {
        if (ConnectFx.active()) ConnectFx.render((ReceivingLevelScreen) (Object) this, graphics);
    }
}
