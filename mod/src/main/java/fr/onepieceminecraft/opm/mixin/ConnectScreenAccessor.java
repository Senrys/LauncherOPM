package fr.onepieceminecraft.opm.mixin;

import net.minecraft.client.gui.screens.ConnectScreen;
import net.minecraft.network.chat.Component;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Accessor;

/** L'étape de la connexion (« Connexion au serveur… », « Entrée dans le monde… ») : client/ConnectFx. */
@Mixin(ConnectScreen.class)
public interface ConnectScreenAccessor {
    @Accessor("status")
    Component opm$status();
}
