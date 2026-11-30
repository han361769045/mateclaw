package vip.mate.rfq;

import org.junit.jupiter.api.Test;
import vip.mate.agent.context.ChatOrigin;
import vip.mate.exception.MateClawException;

import java.util.List;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class RfqDeskToolTest {
    private final RfqService service = mock(RfqService.class);
    private final RfqDeskTool tool = new RfqDeskTool(service);

    @Test void rejectsAnonymousWebAndExternalOrigins() {
        assertThrows(MateClawException.class, () -> tool.myCases(null));
        var anonymous = ChatOrigin.web("c", "42", 1L, null).toToolContext();
        assertThrows(MateClawException.class, () -> tool.getCase("105", anonymous));
        assertThrows(MateClawException.class, () -> tool.candidates("105", anonymous));
        verifyNoInteractions(service);
    }

    @Test void usesNumericAuthenticatedIdentityAndSelectedWorkspace() {
        var context = ChatOrigin.web("c", "different-display-name", 2L, null, null, 42L).toToolContext();
        when(service.cases(2L, 42L)).thenReturn(List.of());
        assertTrue(tool.myCases(context).isEmpty());
        tool.getCase("105", context);
        tool.candidates("105", context);
        verify(service).cases(2L, 42L);
        verify(service).get(2L, 42L, "105");
        verify(service).candidates(2L, 42L, "105");
    }
}
