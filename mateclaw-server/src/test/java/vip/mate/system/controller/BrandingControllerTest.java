package vip.mate.system.controller;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;

import javax.imageio.ImageIO;
import java.awt.image.BufferedImage;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.jupiter.api.Assertions.*;

class BrandingControllerTest {
    @Test
    void blankSettingsKeepTheBuiltInBrand() {
        var controller = new BrandingController(" ", "");
        assertEquals("MateClaw", controller.branding().getData().name());
        assertNull(controller.branding().getData().logoUrl());
        assertEquals(HttpStatus.NOT_FOUND, controller.logo().getStatusCode());
    }

    @Test
    void servesOnlyTheConfiguredPng(@TempDir Path dir) throws Exception {
        Path logo = dir.resolve("company.png");
        ImageIO.write(new BufferedImage(1, 1, BufferedImage.TYPE_INT_ARGB), "png", logo.toFile());
        var controller = new BrandingController("公司 AI", logo.toString());
        assertEquals("公司 AI", controller.branding().getData().name());
        assertEquals("/api/v1/settings/branding/logo.png", controller.branding().getData().logoUrl());
        assertEquals(MediaType.IMAGE_PNG, controller.logo().getHeaders().getContentType());
        assertArrayEquals(Files.readAllBytes(logo), controller.logo().getBody());

        Files.writeString(logo, "unrelated file");
        assertNull(new BrandingController("公司 AI", logo.toString()).branding().getData().logoUrl());
    }
}
